#!/usr/bin/env node
// Render a Builder Hub demo from demo.json.
// Deps: node, rsvg-convert, ffmpeg (libx264 + aac).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const specPath = resolve(process.argv[2] || "");
if (!process.argv[2] || !existsSync(specPath)) {
  console.error("usage: render.mjs <demo.json>");
  process.exit(2);
}
const spec = JSON.parse(readFileSync(specPath, "utf8"));
const root = dirname(specPath);
const outDir = join(root, "out");
const scenesDir = join(outDir, "scenes");
mkdirSync(scenesDir, { recursive: true });

const W = spec.size?.[0] ?? 1920;
const H = spec.size?.[1] ?? 1080;
const FPS = spec.fps ?? 30;
const b = {
  bg: "#111111",
  surface: "#151719",
  stroke: "#2A2E33",
  fg: "#FFFFFF",
  dim: "#EAEAE7",
  muted: "#8D939B",
  accent: "#DA4800",
  mono: "JetBrains Mono, DejaVu Sans Mono",
  sans: "Inter, DejaVu Sans",
  ...(spec.brand || {}),
};

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function wrap(text, max) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = "";
  for (const w of words) {
    if ((line + " " + w).trim().length > max) {
      if (line) lines.push(line.trim());
      line = w;
    } else line += " " + w;
  }
  if (line.trim()) lines.push(line.trim());
  return lines.slice(0, 3);
}

function svgCard(sc) {
  const title = sc.title ?? "";
  const size = title.length > 22 ? 66 : title.length > 14 ? 80 : 96;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <rect width="${W}" height="${H}" fill="${b.bg}"/>
  <rect x="${W * 0.073}" y="${H / 2 - 150}" width="112" height="6" fill="${b.accent}"/>
  <text x="${W * 0.073}" y="${H / 2 + 10}" font-family="${b.mono}" font-size="${size}"
        font-weight="bold" fill="${b.fg}">${esc(title)}</text>
  <text x="${W * 0.073 + 4}" y="${H / 2 + 86}" font-family="${b.sans}" font-size="34"
        fill="${b.muted}">${esc(sc.sub ?? "")}</text>
</svg>`;
}

function svgCaption(sc) {
  const label = (sc.label ?? "").toUpperCase();
  const lines = wrap(sc.caption ?? "", 52);
  const boxH = 108 + lines.length * 42;
  const y0 = H - boxH - 64;
  const body = lines
    .map((l, i) => `<text x="${W * 0.073 + 40}" y="${y0 + 92 + i * 42}"
        font-family="${b.sans}" font-size="34" fill="${b.dim}">${esc(l)}</text>`)
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <rect x="${W * 0.073}" y="${y0}" width="1160" height="${boxH}" rx="8"
        fill="${b.surface}" fill-opacity="0.94" stroke="${b.stroke}"/>
  <text x="${W * 0.073 + 40}" y="${y0 + 46}" font-family="${b.mono}" font-size="21"
        letter-spacing="3" fill="${b.accent}">${esc(label)}</text>
  ${body}
</svg>`;
}

function png(svg, name) {
  const s = join(scenesDir, name.replace(/\.png$/, "") + ".svg");
  const p = join(scenesDir, name);
  writeFileSync(s, svg);
  execFileSync("rsvg-convert", ["-w", String(W), "-h", String(H), s, "-o", p]);
  return p;
}

function ff(args) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    stdio: ["ignore", "inherit", "inherit"],
  });
}

const color = (c) => "0x" + c.replace("#", "");
const ENC = [
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
  "-pix_fmt", "yuv420p", "-r", String(FPS),
  "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
  "-movflags", "+faststart",
];
const SILENT = ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"];

const hasAudio = (f) => {
  try {
    return execFileSync("ffprobe", [
      "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
      "-of", "csv=p=0", f,
    ]).toString().trim().length > 0;
  } catch {
    return false;
  }
};

const parts = [];
for (const [i, sc] of spec.scenes.entries()) {
  const name = String(i + 1).padStart(2, "0") + "-" + slug(sc.id ?? sc.kind);
  const dest = join(scenesDir, name + ".mp4");
  parts.push(dest);

  if (sc.kind === "card") {
    const still = png(svgCard(sc), name + ".png");
    ff([
      "-loop", "1", "-framerate", String(FPS), "-t", String(sc.seconds ?? 2.5), "-i", still,
      ...SILENT, "-shortest",
      "-vf", `scale=${W}:${H},setsar=1,format=yuv420p`,
      ...ENC, dest,
    ]);
    continue;
  }

  if (sc.kind === "clip") {
    const src = resolve(root, sc.source);
    if (!existsSync(src)) throw new Error(`missing source for ${sc.id}: ${src}`);
    const speed = sc.speed && sc.speed > 0 ? sc.speed : 1;
    const dur = (sc.dur ?? 8) / speed;
    const ss = sc.in ?? 0;
    const cap = sc.caption || sc.label ? png(svgCaption(sc), name + "-cap.png") : null;

    const chain = [
      `scale=${W}:${H}:force_original_aspect_ratio=decrease`,
      `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${color(b.bg)}`,
      "setsar=1",
      `setpts=PTS/${speed}`,
      `fps=${FPS}`,
    ];
    const keepAudio = speed === 1 && hasAudio(src);

    const args = ["-ss", String(ss), "-t", String(dur * speed), "-i", src];
    if (cap) args.push("-i", cap);
    if (!keepAudio) args.push(...SILENT);

    if (cap) {
      args.push(
        "-filter_complex",
        `[0:v]${chain.join(",")}[bg];[bg][1:v]overlay=0:0:format=auto[v]`,
        "-map", "[v]",
      );
    } else {
      args.push("-vf", chain.join(","), "-map", "0:v");
    }
    args.push("-map", keepAudio ? "0:a" : "1:a", "-t", String(dur), ...ENC, dest);
    ff(args);
    continue;
  }

  throw new Error(`unknown scene kind: ${sc.kind}`);
}

const list = join(scenesDir, "list.txt");
writeFileSync(list, parts.map((p) => `file '${p}'`).join("\n") + "\n");
const final = join(outDir, (spec.demo ? slug(spec.demo) : "demo") + ".mp4");
ff(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", final]);

const poster = join(outDir, (spec.demo ? slug(spec.demo) : "demo") + "-poster.png");
ff(["-ss", "1", "-i", final, "-frames:v", "1", poster]);
rmSync(list, { force: true });

const info = execFileSync("ffprobe", [
  "-v", "error", "-show_entries", "format=duration:stream=width,height,r_frame_rate",
  "-of", "json", final,
]).toString();
console.log(JSON.stringify({ video: final, poster, probes: JSON.parse(info) }, null, 2));
