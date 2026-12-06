param([ValidateSet("image", "pdf")][string] $Kind)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
$methods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$operation = $methods | Where-Object { $_.IsGenericMethod -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$action = $methods | Where-Object { !$_.IsGenericMethod -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
function Await-Result($op, [Type]$type) {
    $task = $operation.MakeGenericMethod($type).Invoke($null, @($op))
    return $task.GetAwaiter().GetResult()
}
function Read-Image($stream, $engine) {
    $stream.Seek(0)
    $decoder = Await-Result ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    if ($decoder.PixelWidth -gt 4096 -or $decoder.PixelHeight -gt 4096 -or [long]$decoder.PixelWidth * $decoder.PixelHeight -gt 10000000) { throw 'Image exceeds size limit' }
    $bitmap = Await-Result ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    try {
        $result = Await-Result ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        foreach ($line in $result.Lines) { [Console]::WriteLine($line.Text) }
    } finally { $bitmap.Dispose() }
}
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (!$engine) { exit 1 }
$memory = [IO.MemoryStream]::new()
try {
    [Console]::OpenStandardInput().CopyTo($memory)
    $memory.Position = 0
    $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
    if ($Kind -eq 'image') { Read-Image $stream $engine; exit 0 }
    $pdf = Await-Result ([Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($stream)) ([Windows.Data.Pdf.PdfDocument])
    if ($pdf.PageCount -gt 4) { exit 1 }
    for ($i = 0; $i -lt $pdf.PageCount; $i++) {
        $page = $pdf.GetPage($i)
        $rendered = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
        try {
            $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
            $ratio = 2000.0 / [Math]::Max($page.Size.Width, $page.Size.Height)
            $options.DestinationWidth = [uint32][Math]::Max(1, [Math]::Round($page.Size.Width * $ratio))
            $options.DestinationHeight = [uint32][Math]::Max(1, [Math]::Round($page.Size.Height * $ratio))
            $render = $action.Invoke($null, @($page.RenderToStreamAsync($rendered, $options)))
            $render.Wait()
            Read-Image $rendered $engine
        } finally { $rendered.Dispose(); $page.Dispose() }
    }
} finally { $memory.Dispose() }
