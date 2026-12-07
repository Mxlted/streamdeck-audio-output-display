import { CORE_AUDIO_CSHARP } from "./core-audio.js";

// The one-shot fallback uses the same role order and property reader as the watcher.
export const POWERSHELL_DETECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
    Add-Type -Language CSharp -TypeDefinition @'
${CORE_AUDIO_CSHARP}
'@ -ReferencedAssemblies 'System.Core'

    $name = [DefaultAudioPlugin.CoreAudio]::DefaultRenderName()
    Write-Output ("OK" + [char]9 + $name)
} catch {
    Write-Output ("ERR" + [char]9 + $_.Exception.Message)
}
`;
