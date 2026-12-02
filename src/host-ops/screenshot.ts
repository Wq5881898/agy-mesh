import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { LIMITS } from "../types.js";

const execFileAsync = promisify(execFile);

export interface ScreenshotRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotOptions {
  outputDir: string;
  maxWidth?: number;
  quality?: number;
  fullRes?: boolean;
  region?: ScreenshotRegion;
}

export interface ScreenshotResult {
  available: boolean;
  reason?: string;
  filePath?: string;
  rawFilePath?: string;
  mimeType?: "image/jpeg" | "image/png";
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  bytes?: number;
  isLikelyBlackScreen?: boolean;
}

export async function checkScreenshotCapability(): Promise<{
  available: boolean;
  backend: string;
  reason?: string;
}> {
  if (process.platform === "win32") {
    return { available: true, backend: "windows-dotnet-drawing" };
  }

  if (process.platform === "linux") {
    const hasDisplay = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
    if (!hasDisplay) {
      return {
        available: false,
        backend: "none",
        reason: "Headless Linux session (no DISPLAY or WAYLAND_DISPLAY).",
      };
    }
    for (const tool of ["grim", "scrot", "import"]) {
      try {
        await execFileAsync("which", [tool], { timeout: 3000 });
        return { available: true, backend: tool };
      } catch {
        // continue
      }
    }
    return {
      available: false,
      backend: "none",
      reason: "Desktop detected, but neither grim, scrot, nor ImageMagick import is installed.",
    };
  }

  if (process.platform === "darwin") {
    return { available: true, backend: "screencapture" };
  }

  return {
    available: false,
    backend: "none",
    reason: `Unsupported platform for screenshot: ${process.platform}`,
  };
}

/**
 * Captures the active desktop (or a region) and produces a lightweight compressed copy
 * (default <= 1280px wide JPEG) while preserving the full-resolution PNG on disk.
 */
export async function captureScreenshot(options: ScreenshotOptions): Promise<ScreenshotResult> {
  const cap = await checkScreenshotCapability();
  if (!cap.available) {
    return { available: false, reason: cap.reason ?? "Screenshot unavailable on this node." };
  }

  fs.mkdirSync(options.outputDir, { recursive: true });
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomBytes(3).toString("hex")}`;
  const rawPath = path.join(options.outputDir, `shot_${stamp}_raw.png`);
  const outPath = options.fullRes
    ? rawPath
    : path.join(options.outputDir, `shot_${stamp}.jpg`);

  if (process.platform === "win32") {
    return captureWindowsScreenshot({
      rawPath,
      outPath,
      maxWidth: options.maxWidth ?? LIMITS.SCREENSHOT_DEFAULT_MAX_WIDTH,
      quality: options.quality ?? LIMITS.SCREENSHOT_DEFAULT_QUALITY,
      fullRes: Boolean(options.fullRes),
      region: options.region,
    });
  }

  if (process.platform === "linux") {
    return captureLinuxScreenshot(cap.backend, rawPath);
  }

  if (process.platform === "darwin") {
    await execFileAsync("screencapture", ["-x", rawPath], { timeout: 15_000 });
    const stat = fs.statSync(rawPath);
    return {
      available: true,
      filePath: rawPath,
      rawFilePath: rawPath,
      mimeType: "image/png",
      bytes: stat.size,
    };
  }

  return { available: false, reason: "Unsupported platform" };
}

async function captureWindowsScreenshot(params: {
  rawPath: string;
  outPath: string;
  maxWidth: number;
  quality: number;
  fullRes: boolean;
  region?: ScreenshotRegion;
}): Promise<ScreenshotResult> {
  const regionCode = params.region
    ? `$x=${Math.round(params.region.x)}; $y=${Math.round(params.region.y)}; $w=${Math.round(params.region.width)}; $h=${Math.round(params.region.height)};`
    : `$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen; $x=$bounds.X; $y=$bounds.Y; $w=$bounds.Width; $h=$bounds.Height;`;

  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class DpiHelper { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'
[DpiHelper]::SetProcessDPIAware() | Out-Null

${regionCode}
if ($w -le 0 -or $h -le 0) { throw "Invalid capture dimensions: \${w}x\${h}" }

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($x, $y, 0, 0, $bmp.Size)
$g.Dispose()

# Sample a 5x5 grid to detect all-black Session-0 / headless captures
$nonBlack = 0
for ($ix = 1; $ix -le 5; $ix++) {
  for ($iy = 1; $iy -le 5; $iy++) {
    $px = $bmp.GetPixel([int]($w * $ix / 6), [int]($h * $iy / 6))
    if ($px.R -gt 2 -or $px.G -gt 2 -or $px.B -gt 2) { $nonBlack++ }
  }
}

$rawPath = '${escapePsSingle(params.rawPath)}'
$bmp.Save($rawPath, [System.Drawing.Imaging.ImageFormat]::Png)

$outW = $w
$outH = $h
$outPath = '${escapePsSingle(params.outPath)}'
$fullRes = $${params.fullRes ? "true" : "false"}

if (-not $fullRes) {
  $maxW = ${Math.max(160, Math.round(params.maxWidth))}
  if ($w -gt $maxW) {
    $outW = $maxW
    $outH = [int][Math]::Round($h * ($maxW / [double]$w))
  }
  $scaled = New-Object System.Drawing.Bitmap($outW, $outH)
  $sg = [System.Drawing.Graphics]::FromImage($scaled)
  $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $sg.DrawImage($bmp, 0, 0, $outW, $outH)
  $sg.Dispose()

  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${Math.min(100, Math.max(30, Math.round(params.quality)))})
  $scaled.Save($outPath, $codec, $encParams)
  $scaled.Dispose()
}

$bmp.Dispose()
@{
  originalWidth = $w
  originalHeight = $h
  width = $outW
  height = $outH
  nonBlackSamples = $nonBlack
} | ConvertTo-Json -Compress
`;

  const encoded = Buffer.from(psScript, "utf16le").toString("base64");
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { timeout: 20_000, windowsHide: true },
    );

    const parsed = JSON.parse(stdout.trim()) as {
      originalWidth: number;
      originalHeight: number;
      width: number;
      height: number;
      nonBlackSamples: number;
    };
    const stat = fs.statSync(params.outPath);

    return {
      available: true,
      filePath: params.outPath,
      rawFilePath: params.rawPath,
      mimeType: params.fullRes ? "image/png" : "image/jpeg",
      width: parsed.width,
      height: parsed.height,
      originalWidth: parsed.originalWidth,
      originalHeight: parsed.originalHeight,
      bytes: stat.size,
      isLikelyBlackScreen: parsed.nonBlackSamples === 0,
    };
  } catch (err: unknown) {
    return {
      available: false,
      reason: `Windows screenshot failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function captureLinuxScreenshot(
  backend: string,
  rawPath: string,
): Promise<ScreenshotResult> {
  try {
    if (backend === "grim") {
      await execFileAsync("grim", [rawPath], { timeout: 15_000 });
    } else if (backend === "scrot") {
      await execFileAsync("scrot", [rawPath], { timeout: 15_000 });
    } else if (backend === "import") {
      await execFileAsync("import", ["-window", "root", rawPath], { timeout: 15_000 });
    } else {
      return { available: false, reason: `Unsupported Linux screenshot backend: ${backend}` };
    }
    const stat = fs.statSync(rawPath);
    return {
      available: true,
      filePath: rawPath,
      rawFilePath: rawPath,
      mimeType: "image/png",
      bytes: stat.size,
    };
  } catch (err: unknown) {
    return {
      available: false,
      reason: `Linux screenshot (${backend}) failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function escapePsSingle(value: string): string {
  return value.replace(/'/g, "''");
}
