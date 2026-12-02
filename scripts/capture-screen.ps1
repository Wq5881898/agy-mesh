param(
  [Parameter(Mandatory = $true)][string]$RawPath,
  [Parameter(Mandatory = $true)][string]$OutPath,
  [int]$MaxWidth = 1280,
  [int]$Quality = 78,
  [switch]$FullRes,
  [int]$RegionX = -1,
  [int]$RegionY = -1,
  [int]$RegionW = 0,
  [int]$RegionH = 0
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

if ($RegionW -gt 0 -and $RegionH -gt 0) {
  $x = $RegionX
  $y = $RegionY
  $w = $RegionW
  $h = $RegionH
} else {
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $x = $bounds.X
  $y = $bounds.Y
  $w = $bounds.Width
  $h = $bounds.Height
}

if ($w -le 0 -or $h -le 0) {
  throw "Invalid capture dimensions: ${w}x${h}"
}

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($x, $y, 0, 0, $bmp.Size)
$g.Dispose()

$nonBlack = 0
for ($ix = 1; $ix -le 5; $ix++) {
  for ($iy = 1; $iy -le 5; $iy++) {
    $px = $bmp.GetPixel([int]($w * $ix / 6), [int]($h * $iy / 6))
    if ($px.R -gt 2 -or $px.G -gt 2 -or $px.B -gt 2) {
      $nonBlack++
    }
  }
}

$bmp.Save($RawPath, [System.Drawing.Imaging.ImageFormat]::Png)

$outW = $w
$outH = $h

if (-not $FullRes.IsPresent) {
  if ($w -gt $MaxWidth -and $MaxWidth -ge 160) {
    $outW = $MaxWidth
    $outH = [int][Math]::Round($h * ($MaxWidth / [double]$w))
  }
  $scaled = New-Object System.Drawing.Bitmap($outW, $outH)
  $sg = [System.Drawing.Graphics]::FromImage($scaled)
  $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $sg.DrawImage($bmp, 0, 0, $outW, $outH)
  $sg.Dispose()

  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
    Where-Object { $_.MimeType -eq 'image/jpeg' } |
    Select-Object -First 1
  $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter(
    [System.Drawing.Imaging.Encoder]::Quality,
    [long]([Math]::Min(100, [Math]::Max(30, $Quality)))
  )
  $scaled.Save($OutPath, $codec, $encParams)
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
