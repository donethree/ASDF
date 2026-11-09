$ErrorActionPreference = 'Stop'
$root = [System.IO.Path]::GetFullPath($args[0])
$request = Join-Path $root 'request.json'
$release = Join-Path $root 'release'
$denied = Join-Path $root 'denied.json'
$handles = @()
$deadline = [DateTime]::UtcNow.AddSeconds(12)
function Wait-File([string]$path) {
    while (-not [System.IO.File]::Exists($path)) {
        if ([DateTime]::UtcNow -gt $deadline) { throw "Native handle fixture deadline: $path" }
        Start-Sleep -Milliseconds 5
    }
}
try {
    [System.IO.File]::WriteAllText((Join-Path $root 'started'), 'ready')
    Wait-File (Join-Path $root 'request-ready')
    $input = [System.IO.File]::ReadAllText($request) | ConvertFrom-Json
    foreach ($path in $input.paths) {
        $full = [System.IO.Path]::GetFullPath($path)
        if (-not $full.StartsWith($input.fixtureRoot + [System.IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Handle target must be inside the exact test fixture'
        }
        $handles += [System.IO.File]::Open($full, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
    }
    [System.IO.File]::WriteAllText((Join-Path $root 'ready'), 'held')
    Wait-File (Join-Path $root 'denied-ready')
    $observed = [ordered]@{ denied = ([System.IO.File]::ReadAllText($denied) | ConvertFrom-Json) }
    if ([System.IO.File]::Exists($input.destination)) {
        $observed.oldBytes = [System.IO.File]::ReadAllText($input.destination)
    }
    $delay = [System.Diagnostics.Stopwatch]::StartNew()
    if ($input.delayAfterDenialMs -gt 0) { Start-Sleep -Milliseconds $input.delayAfterDenialMs }
    $observed.holderDelayMs = $delay.Elapsed.TotalMilliseconds
    if ($input.mode -eq 'collision') {
        [System.IO.Directory]::CreateDirectory($input.destination) | Out-Null
    }
    [System.IO.File]::WriteAllText((Join-Path $root 'observed.json'), ($observed | ConvertTo-Json -Depth 8))
    if ($input.mode -eq 'hold') { Wait-File $release }
} catch {
    [System.IO.File]::WriteAllText((Join-Path $root 'error.txt'), $_.Exception.ToString())
    exit 1
} finally {
    foreach ($handle in $handles) { $handle.Dispose() }
    $acknowledgement = [ordered]@{
        disposedHandles = $handles.Count
        targetExists = ([System.IO.Directory]::Exists($input.destination) -or [System.IO.File]::Exists($input.destination))
    }
    [System.IO.File]::WriteAllText((Join-Path $root 'closed.json'), ($acknowledgement | ConvertTo-Json))
    [System.IO.File]::WriteAllText((Join-Path $root 'closed'), 'closed')
}
