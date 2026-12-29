Add-Type -AssemblyName System.Drawing

$outDir = Join-Path $PSScriptRoot '..\icons'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

function New-RoundedRectPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = [single]($r * 2)
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc([single]($x + $w - $d), $y, $d, $d, 270, 90)
  $p.AddArc([single]($x + $w - $d), [single]($y + $h - $d), $d, $d, 0, 90)
  $p.AddArc($x, [single]($y + $h - $d), $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

foreach ($size in 16, 32, 48, 128) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)

  $bgPath = New-RoundedRectPath 0 0 $size $size ([single]($size * 0.24))
  $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.PointF(0, 0)),
    (New-Object System.Drawing.PointF($size, $size)),
    [System.Drawing.ColorTranslator]::FromHtml('#5c7cfa'),
    [System.Drawing.ColorTranslator]::FromHtml('#3b5bdb'))
  $g.FillPath($bgBrush, $bgPath)

  # 白色聊天气泡
  $bw = $size * 0.56
  $bh = $size * 0.40
  $bx = ($size - $bw) / 2
  $by = $size * 0.25
  $bubblePath = New-RoundedRectPath $bx $by $bw $bh ([single]($size * 0.13))
  $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  $g.FillPath($white, $bubblePath)

  # 气泡尾巴
  $pts = @(
    (New-Object System.Drawing.PointF([single]($bx + $bw * 0.28), [single]($by + $bh - 1))),
    (New-Object System.Drawing.PointF([single]($bx + $bw * 0.12), [single]($by + $bh + $size * 0.10))),
    (New-Object System.Drawing.PointF([single]($bx + $bw * 0.50), [single]($by + $bh - 1)))
  )
  $g.FillPolygon($white, $pts)

  # 三个小圆点
  $dotR = [single]([Math]::Max($size * 0.045, 0.6))
  $dotY = [single]($by + $bh / 2)
  $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#4c6ef5'))
  foreach ($k in -1, 0, 1) {
    $cx = [single]($size / 2 + $k * $size * 0.14)
    $g.FillEllipse($dotBrush, [single]($cx - $dotR), [single]($dotY - $dotR), [single]($dotR * 2), [single]($dotR * 2))
  }

  $outPath = Join-Path $outDir ("icon{0}.png" -f $size)
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose()
  $bmp.Dispose()
  Write-Host "wrote $outPath"
}
