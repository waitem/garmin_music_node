import { spawn } from "child_process";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BITRATE_BPS = 320_000;

interface ProbeResult {
  format?: {
    bit_rate?: string;
  };
  streams?: Array<{
    codec_type?: string;
    bit_rate?: string;
  }>;
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `${command} failed${code !== null ? ` with exit code ${code}` : ""}${signal ? ` (${signal})` : ""}`,
          ),
        );
      }
    });
  });
}

async function runJson(command: string, args: string[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    child.once("error", reject);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.once("exit", (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(
            `${command} failed${code !== null ? ` with exit code ${code}` : ""}${signal ? ` (${signal})` : ""}`,
          ),
        );
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`Could not parse ${command} output: ${String(error)}`));
      }
    });
  });
}

function replaceGermanUmlauts(value: string): string {
  return value
    .replaceAll("Ä", "Ae")
    .replaceAll("ä", "ae")
    .replaceAll("Ö", "Oe")
    .replaceAll("ö", "oe")
    .replaceAll("Ü", "Ue")
    .replaceAll("ü", "ue")
    .replaceAll("ẞ", "Ss")
    .replaceAll("ß", "ss");
}

export function sanitizeFilename(value: string): string {
  const extension = path.extname(value);
  const stem = extension ? value.slice(0, -extension.length) : value;
  const safeStem = replaceGermanUmlauts(stem)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\d+(?:-\d+)?(?:\s*[-.]\s*|\s+)/, "")
    .trim()
    .replace(/[^a-zA-Z0-9 _-]/g, "_")
    .replace(/\s*_\s*/g, "_")
    .replace(/_+/g, "_")
    .replace(/[-_]+$/, "");
  const safeExtension = replaceGermanUmlauts(extension).replace(/[^a-zA-Z0-9_.-]/g, "_");
  return `${safeStem || "Music"}${safeExtension}`.toLowerCase();
}

async function probeBitrate(filePath: string): Promise<number | undefined> {
  const result = (await runJson("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=bit_rate:stream=codec_type,bit_rate",
    "-of",
    "json",
    filePath,
  ])) as ProbeResult;

  const audioStream = result.streams?.find((stream) => stream.codec_type === "audio");
  const bitrateValue = audioStream?.bit_rate ?? result.format?.bit_rate;
  if (!bitrateValue) {
    return undefined;
  }

  const bitrate = Number.parseInt(bitrateValue, 10);
  return Number.isFinite(bitrate) ? bitrate : undefined;
}

async function uniqueDestination(
  directory: string,
  fileName: string,
  reservedPaths: Set<string>,
): Promise<string> {
  const extension = path.extname(fileName);
  const stem = extension ? fileName.slice(0, -extension.length) : fileName;
  let candidate = path.join(directory, fileName);
  let suffix = 2;

  while (true) {
    if (reservedPaths.has(candidate)) {
      candidate = path.join(directory, `${stem}_${suffix}${extension}`);
      suffix += 1;
      continue;
    }

    try {
      await stat(candidate);
      candidate = path.join(directory, `${stem}_${suffix}${extension}`);
      suffix += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return candidate;
      }
      throw error;
    }
  }
}

async function ensureCommands(commands: string[]): Promise<void> {
  for (const command of commands) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, ["-version"], { stdio: "ignore" });
      child.once("error", () =>
        reject(new Error(`Required command "${command}" was not found in PATH.`)),
      );
      child.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Could not run required command "${command}".`));
      });
    });
  }
}

function resolvePlaylistEntry(entry: string, playlistDirectory: string): string {
  const cleaned = entry.trim().replace(/^"(.*)"$/, "$1");
  return path.isAbsolute(cleaned)
    ? path.normalize(cleaned)
    : path.resolve(playlistDirectory, cleaned);
}

export async function processPlaylist(
  playlistPath: string,
  projectDirectory: string,
  dryRun = false,
): Promise<void> {
  const absolutePlaylist = path.resolve(playlistPath);
  const playlistStat = await stat(absolutePlaylist);
  if (!playlistStat.isFile()) {
    throw new Error(`Playlist is not a file: ${absolutePlaylist}`);
  }
  if (path.extname(absolutePlaylist).toLowerCase() !== ".m3u") {
    throw new Error(`Input playlist must have a .m3u extension: ${absolutePlaylist}`);
  }

  await ensureCommands(dryRun ? ["ffprobe"] : ["ffmpeg", "ffprobe"]);

  const playlistDirectory = path.dirname(absolutePlaylist);
  const playlistName = path.basename(absolutePlaylist, path.extname(absolutePlaylist));
  const musicDirectory = path.join(projectDirectory, "GARMIN", "Music", playlistName);
  if (!dryRun) {
    await mkdir(musicDirectory, { recursive: true });
  } else {
    console.log("DRY RUN: no files or directories will be changed");
  }
  console.log(`Destination directory: ${musicDirectory}`);

  const playlistContent = await readFile(absolutePlaylist, "utf8");
  const destinationEntries: string[] = [];
  const reservedPaths = new Set<string>();

  for (const rawLine of playlistContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#")) {
      if (line === "#EXTM3U") continue;
      destinationEntries.push(line);
      continue;
    }

    const sourcePath = resolvePlaylistEntry(line, playlistDirectory);
    let sourceStat;
    try {
      sourceStat = await stat(sourcePath);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        throw new Error(
          `Could not find the playlist track "${line}". Looked for it here:\n${sourcePath}\nCheck that the file exists and that the playlist entry points to the correct location.`,
        );
      }
      throw error;
    }
    if (!sourceStat.isFile()) {
      throw new Error(`Playlist track is not a file: ${sourcePath}`);
    }

    const sourceName = path.basename(sourcePath);
    const sourceExtension = path.extname(sourceName);
    const baseName = sanitizeFilename(sourceName);
    let targetName = baseName;

    const bitrate = await probeBitrate(sourcePath);
    if (bitrate !== undefined && bitrate > MAX_BITRATE_BPS) {
      targetName = `${path.basename(baseName, sourceExtension)}.mp3`;
    }

    const targetPath = await uniqueDestination(musicDirectory, targetName, reservedPaths);
    reservedPaths.add(targetPath);

    const transcode = bitrate !== undefined && bitrate > MAX_BITRATE_BPS;
    const relativeToGarmin = path.relative(path.join(projectDirectory, "GARMIN"), targetPath).split(path.sep).join("/");
    destinationEntries.push(relativeToGarmin);

    if (dryRun) {
      const bitrateDescription =
        bitrate === undefined ? "unknown" : `${Math.round(bitrate / 1000)} kbps`;
      const action = transcode
        ? "transcode to MP3 at 320 kbps"
        : bitrate === undefined
          ? "copy unchanged (bitrate could not be determined)"
          : "copy unchanged";
      console.log(`- ${action}: ${sourcePath}`);
      console.log(`  -> ${targetPath}`);
      console.log(`  playlist: ${relativeToGarmin} (source bitrate: ${bitrateDescription})`);
      continue;
    }

    if (transcode) {
      await run("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-i",
        sourcePath,
        "-map",
        "0:a:0",
        "-map",
        "0:v?",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "320k",
        "-c:v",
        "copy",
        "-map_metadata",
        "0",
        "-id3v2_version",
        "3",
        targetPath,
      ]);
    } else {
      await copyFile(sourcePath, targetPath);
    }
  }

  const outputPlaylist = path.join(musicDirectory, `${sanitizeFilename(playlistName)}.m3u8`);
  if (dryRun) {
    console.log(`Would write playlist with ${destinationEntries.length} entries: ${outputPlaylist}`);
    console.log("DRY RUN complete; no changes were made");
    return;
  }
  await writeFile(outputPlaylist, `${destinationEntries.join("\n")}\n`, "utf8");
  console.log(`Created ${destinationEntries.length} playlist entries in ${musicDirectory}`);
  console.log(`Playlist: ${outputPlaylist}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run") || args.includes("-n");
  const positionalArgs = args.filter((arg) => arg !== "--dry-run" && arg !== "-n");
  const unknownArgs = positionalArgs.filter((arg) => arg.startsWith("-"));

  if (unknownArgs.length > 0) {
    console.error(`Unknown option: ${unknownArgs[0]}`);
    console.error("Usage: garmin-music [--dry-run|-n] <path-to-playlist.m3u>");
    process.exitCode = 1;
    return;
  }

  if (positionalArgs.length !== 1) {
    console.error("Usage: garmin-music [--dry-run|-n] <path-to-playlist.m3u>");
    process.exitCode = 1;
    return;
  }

  const playlistPath = positionalArgs[0];
  if (!playlistPath) {
    console.error("Usage: garmin-music [--dry-run|-n] <path-to-playlist.m3u>");
    process.exitCode = 1;
    return;
  }

  await processPlaylist(playlistPath, process.cwd(), dryRun);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
