param([string]$Language, [int]$SampleRate)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
if ($Language -eq 'list') {
  [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() | ForEach-Object { [Console]::WriteLine($_.Culture.Name) }
  exit 0
}
$format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new($SampleRate, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$audio = [IO.MemoryStream]::new()
$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new([Globalization.CultureInfo]::GetCultureInfo($Language))
try {
  [Console]::OpenStandardInput().CopyTo($audio)
  $audio.Position = 0
  $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
  $engine.SetInputToAudioStream($audio, $format)
  while ($null -ne ($result = $engine.Recognize())) { [Console]::WriteLine($result.Text) }
} finally {
  $engine.Dispose()
  $audio.Dispose()
}
