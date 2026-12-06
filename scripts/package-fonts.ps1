param(
    [string]$OutputDirectory,
    [string]$Tag = 'latest',
    [switch]$RequireAll
)
# Freshly archives every font package listed in catalog.json for Release upload
# and writes:
#   - Glide-Dock-font-<id>.zip archives
#   - Enriched release catalog.json (schema v2 with archive, archive_bytes, sha256)
#   - catalog.json.sha256
#   - Backwards-compatible Glide-Dock-fonts-manifest.json (schema v1)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$callerPwd = (Get-Location).ProviderPath
Set-Location $root

if ([string]::IsNullOrWhiteSpace($Tag)) {
    $Tag = 'latest'
}

$local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
    if ([string]::IsNullOrWhiteSpace($local)) { throw 'LOCALAPPDATA is unavailable' }
    $OutputDirectory = Join-Path $local 'Glide-Dock\fonts'
} elseif (-not [IO.Path]::IsPathRooted($OutputDirectory)) {
    $OutputDirectory = Join-Path $callerPwd $OutputDirectory
}
$out = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $out | Out-Null

$catalogPath = Join-Path $root 'catalog.json'
if (-not (Test-Path -LiteralPath $catalogPath)) {
    throw "Font catalog not found: $catalogPath"
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$7z = Get-Command 7z -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
if (-not $7z -and (Test-Path -LiteralPath 'C:\Program Files\7-Zip\7z.exe')) {
    $7z = 'C:\Program Files\7-Zip\7z.exe'
}
$zipCompressionLevel = if ([Enum]::IsDefined([System.IO.Compression.CompressionLevel], 'SmallestSize')) {
    [System.IO.Compression.CompressionLevel]::SmallestSize
} else {
    [System.IO.Compression.CompressionLevel]::Optimal
}

function Get-FileSha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-FontSourceFiles($Entry, [string]$FontsRoot) {
    $fontDir = Join-Path $FontsRoot $Entry.dir
    if (-not (Test-Path -LiteralPath $fontDir)) {
        return $null
    }
    $filesToPack = New-Object System.Collections.Generic.List[string]
    foreach ($file in $Entry.files) {
        $candidate = Join-Path $fontDir $file
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $null
        }
        $filesToPack.Add($candidate)
    }
    if ($filesToPack.Count -eq 0) {
        return $null
    }
    $licensePath = Join-Path $fontDir 'LICENSE.txt'
    if (Test-Path -LiteralPath $licensePath -PathType Leaf) {
        $filesToPack.Add($licensePath)
    }
    return $filesToPack.ToArray()
}

$fontsRoot = Join-Path $root 'fonts'
$catalogRaw = Get-Content -LiteralPath $catalogPath -Raw -Encoding UTF8 | ConvertFrom-Json
$catalogEntries = if ($catalogRaw -is [System.Array]) { $catalogRaw } else { @($catalogRaw) }

$resultsByOrder = @{}
$jobs = New-Object System.Collections.Generic.List[object]
$expectedArchiveNames = New-Object System.Collections.Generic.HashSet[string] ([StringComparer]::OrdinalIgnoreCase)

for ($order = 0; $order -lt $catalogEntries.Count; $order++) {
    $entry = $catalogEntries[$order]
    $archiveName = "Glide-Dock-font-$($entry.id).zip"
    [void]$expectedArchiveNames.Add($archiveName)
    $archivePath = Join-Path $out $archiveName
    $filePaths = Get-FontSourceFiles -Entry $entry -FontsRoot $fontsRoot

    if ($null -eq $filePaths) {
        if ($RequireAll) {
            $fontDir = Join-Path $fontsRoot $entry.dir
            throw "Missing font package '$($entry.id)' ($($entry.dir)): font files were not found under $fontDir."
        }
        continue
    }

    $totalSourceBytes = [int64]0
    foreach ($filePath in $filePaths) {
        $totalSourceBytes += [int64](Get-Item -LiteralPath $filePath).Length
    }
    $jobs.Add([PSCustomObject]@{
        Order            = $order
        Entry            = $entry
        ArchiveName      = $archiveName
        ArchivePath      = $archivePath
        FilePaths        = @($filePaths)
        TotalSourceBytes = $totalSourceBytes
    })
}

if ($jobs.Count -gt 0) {
    $runTempRoot = Join-Path ([IO.Path]::GetTempPath()) ("glide-package-fonts-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $runTempRoot | Out-Null

    $workerScript = {
        param(
            [string]$EntryId,
            [string]$EntryDir,
            [string]$ArchiveName,
            [string[]]$FilePaths,
            [string]$StageDir,
            [string]$TempArchivePath,
            [string]$OutArchivePath,
            [string]$SevenZipPath,
            [string]$ZipCompressionLevelName
        )
        $ErrorActionPreference = 'Stop'

        New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
        try {
            if (Test-Path -LiteralPath $TempArchivePath) {
                Remove-Item -LiteralPath $TempArchivePath -Force
            }

            if (-not [string]::IsNullOrWhiteSpace($SevenZipPath)) {
                foreach ($sourceFile in $FilePaths) {
                    Copy-Item -LiteralPath $sourceFile -Destination (Join-Path $StageDir ([IO.Path]::GetFileName($sourceFile))) -Force
                }
                & $SevenZipPath a -tzip -mx=9 -mm=Deflate -mfb=258 -mpass=15 $TempArchivePath (Join-Path $StageDir '*') | Out-Null
                if ($LASTEXITCODE -ne 0) {
                    throw "7z compression failed for $ArchiveName ($LASTEXITCODE)"
                }
            } else {
                Add-Type -AssemblyName System.IO.Compression
                Add-Type -AssemblyName System.IO.Compression.FileSystem
                $level = [System.Enum]::Parse([System.IO.Compression.CompressionLevel], $ZipCompressionLevelName)
                $zip = [System.IO.Compression.ZipFile]::Open($TempArchivePath, [System.IO.Compression.ZipArchiveMode]::Create)
                try {
                    foreach ($sourceFile in $FilePaths) {
                        $entryName = [IO.Path]::GetFileName($sourceFile)
                        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                            $zip,
                            $sourceFile,
                            $entryName,
                            $level
                        ) | Out-Null
                    }
                } finally {
                    $zip.Dispose()
                }
            }

            $archiveBytes = [int64](Get-Item -LiteralPath $TempArchivePath).Length
            $hash = (Get-FileHash -LiteralPath $TempArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()

            $outTmp = "$OutArchivePath.tmp"
            if (Test-Path -LiteralPath $outTmp) { Remove-Item -LiteralPath $outTmp -Force }
            Move-Item -LiteralPath $TempArchivePath -Destination $outTmp -Force
            Move-Item -LiteralPath $outTmp -Destination $OutArchivePath -Force

            return [PSCustomObject]@{
                id            = $EntryId
                dir           = $EntryDir
                archive       = $ArchiveName
                archive_bytes = $archiveBytes
                sha256        = $hash
            }
        } finally {
            if (Test-Path -LiteralPath $StageDir) {
                Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
            }
            if (Test-Path -LiteralPath $TempArchivePath) {
                Remove-Item -LiteralPath $TempArchivePath -Force -ErrorAction SilentlyContinue
            }
        }
    }

    try {
        $sortedJobs = @($jobs | Sort-Object TotalSourceBytes -Descending)
        $maxWorkers = [Math]::Min($sortedJobs.Count, [Math]::Min(8, [Math]::Max(1, [Environment]::ProcessorCount)))
        Write-Host ("Compressing $($jobs.Count) font package(s) using $maxWorkers worker(s)...")

        if ($maxWorkers -le 1) {
            foreach ($job in $sortedJobs) {
                $stageDir = Join-Path $runTempRoot ("stage-" + $job.Entry.id)
                $tempArchivePath = Join-Path $runTempRoot $job.ArchiveName
                $resultsByOrder[$job.Order] = & $workerScript `
                    $job.Entry.id `
                    $job.Entry.dir `
                    $job.ArchiveName `
                    $job.FilePaths `
                    $stageDir `
                    $tempArchivePath `
                    $job.ArchivePath `
                    $7z `
                    $zipCompressionLevel.ToString()
            }
        } else {
            $pool = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspacePool(1, $maxWorkers)
            $pool.Open()
            $handles = New-Object System.Collections.Generic.List[object]
            try {
                foreach ($job in $sortedJobs) {
                    $stageDir = Join-Path $runTempRoot ("stage-" + $job.Entry.id)
                    $tempArchivePath = Join-Path $runTempRoot $job.ArchiveName

                    $ps = [System.Management.Automation.PowerShell]::Create()
                    $ps.RunspacePool = $pool
                    [void]$ps.AddScript($workerScript).
                        AddArgument($job.Entry.id).
                        AddArgument($job.Entry.dir).
                        AddArgument($job.ArchiveName).
                        AddArgument($job.FilePaths).
                        AddArgument($stageDir).
                        AddArgument($tempArchivePath).
                        AddArgument($job.ArchivePath).
                        AddArgument($7z).
                        AddArgument($zipCompressionLevel.ToString())
                    $async = $ps.BeginInvoke()
                    $handles.Add([PSCustomObject]@{
                        Job   = $job
                        PS    = $ps
                        Async = $async
                    })
                }

                $errors = New-Object System.Collections.Generic.List[string]
                foreach ($h in $handles) {
                    try {
                        $output = $h.PS.EndInvoke($h.Async)
                        if ($h.PS.HadErrors -and $h.PS.Streams.Error.Count -gt 0) {
                            $errors.Add("$($h.Job.Entry.id): $($h.PS.Streams.Error[0].ToString())")
                        } elseif ($output.Count -gt 0) {
                            $resultsByOrder[$h.Job.Order] = $output[-1]
                        } else {
                            $errors.Add("$($h.Job.Entry.id): worker returned no manifest entry")
                        }
                    } catch {
                        $errors.Add("$($h.Job.Entry.id): $($_.Exception.Message)")
                    } finally {
                        $h.PS.Dispose()
                    }
                }
                if ($errors.Count -gt 0) {
                    throw ("Font packaging failed:`n" + ($errors -join "`n"))
                }
            } finally {
                $pool.Close()
                $pool.Dispose()
            }
        }
    } finally {
        if (Test-Path -LiteralPath $runTempRoot) {
            Remove-Item -LiteralPath $runTempRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

$manifestEntries = @()
$enrichedCatalogEntries = @()
foreach ($order in ($resultsByOrder.Keys | Sort-Object)) {
    $pkg = $resultsByOrder[$order]
    $src = $catalogEntries[$order]
    $manifestEntries += $pkg
    $enrichedCatalogEntries += [PSCustomObject]@{
        id            = $src.id
        name          = $src.name
        family        = $src.family
        language      = $src.language
        dir           = $src.dir
        files         = @($src.files)
        license       = $src.license
        bundled       = [bool]$src.bundled
        archive       = $pkg.archive
        archive_bytes = [int64]$pkg.archive_bytes
        sha256        = $pkg.sha256
    }
}

if ($manifestEntries.Count -eq 0) {
    Write-Host 'No font binaries found under fonts/; skipped font release manifests.'
    exit 0
}

# Remove stale archives from OutputDirectory if fonts were removed from catalog.json.
Get-ChildItem -LiteralPath $out -File | Where-Object { $_.Name -like 'Glide-Dock-font-*.zip' } | ForEach-Object {
    if (-not $expectedArchiveNames.Contains($_.Name)) {
        Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
    }
}

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

# 1. Legacy v1 manifest (compatibility)
$manifest = [PSCustomObject]@{
    version = 1
    tag     = $Tag
    fonts   = $manifestEntries
}
$manifestPath = Join-Path $out 'Glide-Dock-fonts-manifest.json'
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 5) + "`n", $utf8NoBom)

# 2. Enriched v2 cloud catalog + SHA-256
$releaseCatalog = [PSCustomObject]@{
    version      = 2
    tag          = $Tag
    generated_at = [DateTimeOffset]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    fonts        = $enrichedCatalogEntries
}
$releaseCatalogPath = Join-Path $out 'catalog.json'
[IO.File]::WriteAllText($releaseCatalogPath, ($releaseCatalog | ConvertTo-Json -Depth 6) + "`n", $utf8NoBom)
$catalogHash = Get-FileSha256 $releaseCatalogPath
$catalogShaPath = Join-Path $out 'catalog.json.sha256'
[IO.File]::WriteAllText($catalogShaPath, "$catalogHash  catalog.json`n", $utf8NoBom)

Write-Host ("Packaged $($manifestEntries.Count) font archive(s) + catalog.json into $out ($Tag)")
exit 0
