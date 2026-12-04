# Operator-local CDP guard maintenance. No change to MCP permissions.
# Without -Apply, build and scan only; the running guard is not touched.
param([switch]$Apply)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This maintenance script requires PowerShell 7 on Windows.' }
$Repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')).TrimEnd('\')
$ExpectedRepo = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Desktop-tradingview')).TrimEnd('\')
if ($Repo -ine $ExpectedRepo) { throw 'Use the canonical local DTV checkout.' }

function Get-GuardGitValue {
    param([string[]]$GitArguments)
    $Lines = @(& git.exe -C $Repo @GitArguments 2>$null)
    if ($LASTEXITCODE -ne 0 -or $Lines.Count -ne 1) { throw 'Git checkout verification failed.' }
    return ([string]$Lines[0]).Trim()
}
function Invoke-GuardDocker {
    param([string[]]$DockerArguments)
    & docker.exe @DockerArguments
    if ($LASTEXITCODE -ne 0) { throw 'Docker guard maintenance command failed.' }
}
function Get-GuardDockerValue {
    param([string[]]$DockerArguments)
    $Lines = @(& docker.exe @DockerArguments 2>$null)
    if ($LASTEXITCODE -ne 0 -or $Lines.Count -ne 1) {
        throw "Docker guard inspection failed ($($DockerArguments[0]) $($DockerArguments[1]), exit=$LASTEXITCODE, lines=$($Lines.Count))."
    }
    return ([string]$Lines[0]).Trim()
}
function Assert-CleanGuardCheckout {
    $Status = @(& git.exe -C $Repo status --porcelain)
    if ($LASTEXITCODE -ne 0 -or $Status.Count -ne 0) { throw 'Canonical DTV checkout must be clean.' }
    if ((Get-GuardGitValue @('branch','--show-current')) -cne 'main') { throw 'Use the main branch.' }
    $Head = Get-GuardGitValue @('rev-parse','HEAD')
    if ($Head -notmatch '^[0-9a-f]{40}$' -or
        $Head -cne (Get-GuardGitValue @('rev-parse','refs/remotes/origin/main'))) {
        throw 'Synchronize the reviewed main branch before running this script.'
    }
    return $Head
}
# With Docker's containerd store, the tag identifies an OCI index while the
# container identifies a platform-specific manifest (or a legacy config ID).
function Get-GuardPlatformImageId {
    param([string]$ImageRef, [string]$Platform)
    $InspectArgs = @('image','inspect','--format','{{.Id}}')
    if ($Platform) { $InspectArgs += @('--platform',$Platform) }
    $ImageId = Get-GuardDockerValue ($InspectArgs + @($ImageRef))
    if ($ImageId -notmatch '^sha256:[0-9a-f]{64}$') { throw 'Invalid image identity.' }
    return $ImageId
}
function Get-GuardState {
    # Docker's JSON descriptor uses lowercase OCI field names. Parse the actual
    # JSON instead of evaluating nested Go-template fields (including optional variant).
    $Inspect = (Get-GuardDockerValue @('container','inspect','--format','{{json .}}','dtv-cdp-guard')) | ConvertFrom-Json -ErrorAction Stop
    $Descriptor = $Inspect.ImageManifestDescriptor
    $Image = [string]$Inspect.Image
    $Platform = ''
    if ($null -ne $Descriptor) {
        $Image = [string]$Descriptor.digest
        $Platform = "$($Descriptor.platform.os)/$($Descriptor.platform.architecture)"
        if ($Descriptor.platform.variant) { $Platform += "/$($Descriptor.platform.variant)" }
        if ($Platform -cnotmatch '^linux/[a-z0-9]+(/[a-z0-9]+)?$') {
            throw 'Unexpected CDP guard manifest platform.'
        }
    }
    if ($Inspect.Config.Labels.'com.docker.compose.project' -cne 'tradingview-mcp-public' -or
        $Inspect.Config.Labels.'com.docker.compose.service' -cne 'cdp-guard' -or
        $Image -cnotmatch '^sha256:[0-9a-f]{64}$' -or
        [string]$Inspect.Id -cnotmatch '^[0-9a-f]{64}$' -or
        $Inspect.State.Running -isnot [bool]) {
        throw 'Unexpected CDP guard container identity.'
    }
    return [pscustomobject]@{
        Id=[string]$Inspect.Id; Image=$Image; Running=$Inspect.State.Running
        Health=[string]$Inspect.State.Health.Status; Platform=$Platform
    }
}
function Wait-GuardHealth {
    param([string]$ImageId, [string]$Platform)
    for ($Attempt = 0; $Attempt -lt 45; $Attempt++) {
        try {
            $State = Get-GuardState
            if ($State.Image -ceq $ImageId -and $State.Platform -ceq $Platform -and $State.Running -and $State.Health -ceq 'healthy') {
                return $true
            }
        } catch { }
        Start-Sleep -Seconds 2
    }
    return $false
}

function Release-GuardPromotionTag {
    param([string]$Tag,[string]$ImageId,[string]$ActiveId)
    $PreviousExit=$global:LASTEXITCODE
    $PSNativeCommandUseErrorActionPreference=$false
    try {
        if ($Tag -cnotmatch '^dtv-cdp-guard:(?:reviewed|rollback)-[a-f0-9]{12}$' -or
            $ImageId -cnotmatch '^sha256:[a-f0-9]{64}$' -or $ActiveId -cnotmatch '^sha256:[a-f0-9]{64}$' -or
            ($Tag -cmatch ':rollback-' -and -not $Tag.EndsWith($ImageId.Substring(7,12)))) { throw 'Unexpected guard cleanup identity.' }
        if ((Get-GuardPlatformImageId 'dtv-cdp-guard:local' '') -cne $ActiveId -or
            (Get-GuardPlatformImageId $Tag '') -cne $ImageId) { throw 'Guard image identity changed.' }
        if ($ImageId -ceq $ActiveId) {
            # Same image, only remove the alias after checking container references.
            $Users=@(& docker.exe ps -a --format '{{.Image}}' 2>$null)
            if ($LASTEXITCODE -ne 0 -or @($Users | Where-Object { $_ -cin @($Tag,"docker.io/library/$Tag","library/$Tag") }).Count) { throw 'Guard alias usage not clear.' }
        } else {
            $Users=@(& docker.exe ps -a --filter "ancestor=$ImageId" --format '{{.ID}}' 2>$null)
            if ($LASTEXITCODE -ne 0 -or @($Users | Where-Object { $_ }).Count) { throw 'Prior guard image still referenced.' }
        }
        Invoke-GuardDocker @('image','rm','--no-prune',$Tag) | Out-Null
        return 'released'
    } catch { Write-Warning 'Guard promotion tag retained; cleanup not verified.'; return 'retained' }
    finally { $global:LASTEXITCODE=$PreviousExit }
}


$Head = Assert-CleanGuardCheckout
$Compose = Join-Path $Repo 'compose.public.yaml'
$ComposeHash = (Get-FileHash -LiteralPath $Compose -Algorithm SHA256).Hash
$ComposeArgs = @('compose','--project-directory',$Repo,'-f',$Compose)
$Guard = Get-GuardState
if (-not $Guard.Running -or $Guard.Health -cne 'healthy') {
    throw 'Existing CDP guard is not healthy; recover it before routine maintenance.'
}
$GatewayId = Get-GuardDockerValue @('container','inspect','--format','{{.Id}}','dtv-mcp-gateway')
Invoke-GuardDocker ($ComposeArgs + @('config','--quiet'))

# Prove the existing tag really contains the running platform before spending
# time building. Recheck the immutable index at the actual promotion boundary.
$PreviousIndex = Get-GuardPlatformImageId 'dtv-cdp-guard:local' ''
if ((Get-GuardPlatformImageId 'dtv-cdp-guard:local' $Guard.Platform) -cne $Guard.Image -or
    (Get-GuardPlatformImageId 'dtv-cdp-guard:local' '') -cne $PreviousIndex) {
    throw 'Local guard tag does not match the running platform image; no promotion attempted.'
}

# A separate tag keeps the running image and its normal local tag unchanged during the scan.
$CandidateTag = 'dtv-cdp-guard:reviewed-' + $Head.Substring(0,12)
$Override = New-TemporaryFile
try {
    [IO.File]::WriteAllText($Override.FullName, "services:`n  cdp-guard:`n    image: $CandidateTag`n")
    Invoke-GuardDocker ($ComposeArgs + @('-f',$Override.FullName,'build','--no-cache','cdp-guard'))
    $CandidateId = Get-GuardDockerValue @('image','inspect','--format','{{.Id}}',$CandidateTag)
    if ($CandidateId -notmatch '^sha256:[0-9a-f]{64}$') { throw 'Candidate image identity is invalid.' }
    # The reviewed VEX covers only the exact stable musl package already fixed by Alpine.
    # All other fixable Critical/High findings still block promotion.
    $Vex = Join-Path $Repo 'security\vex\cdp-guard.openvex.json'
    if (-not (Test-Path -LiteralPath $Vex -PathType Leaf)) { throw 'Reviewed guard VEX missing.' }
    $VexHash = (Get-FileHash -LiteralPath $Vex -Algorithm SHA256).Hash
    & docker.exe scout cves --only-severity critical,high --only-fixed --exit-code --vex-location $Vex --vex-author 'DTV maintainers' ("local://" + $CandidateId)
    if ($LASTEXITCODE -ne 0) { throw 'Guard candidate Scout gate failed; running guard untouched.' }
    if ((Get-FileHash -LiteralPath $Vex -Algorithm SHA256).Hash -cne $VexHash) {
        throw 'Reviewed VEX changed during scanning; no promotion attempted.'
    }
    if ((Get-GuardDockerValue @('image','inspect','--format','{{.Id}}',$CandidateTag)) -cne $CandidateId) {
        throw 'Candidate image changed during scanning.'
    }
    Write-Output "CDP_GUARD_CANDIDATE_SCAN_OK image=$CandidateId"
    if (-not $Apply) { return }

    if ((Assert-CleanGuardCheckout) -cne $Head -or
        (Get-FileHash -LiteralPath $Compose -Algorithm SHA256).Hash -cne $ComposeHash -or
        (Get-GuardState).Id -cne $Guard.Id -or
        (Get-GuardDockerValue @('container','inspect','--format','{{.Id}}','dtv-mcp-gateway')) -cne $GatewayId) {
        throw 'Runtime or checkout changed during staging; no promotion attempted.'
    }

    # Resolve the original index only after proving its selected platform is
    # precisely the running guard. Never tag a container's config digest.
    if ((Get-GuardPlatformImageId 'dtv-cdp-guard:local' '') -cne $PreviousIndex -or
        (Get-GuardPlatformImageId 'dtv-cdp-guard:local' $Guard.Platform) -cne $Guard.Image) {
        throw 'Local guard tag does not match the running platform image; no promotion attempted.'
    }
    $CandidatePlatformId = Get-GuardPlatformImageId $CandidateId $Guard.Platform
    $RollbackTag = 'dtv-cdp-guard:rollback-' + $PreviousIndex.Substring(7,12)
    Invoke-GuardDocker @('image','tag',$PreviousIndex,$RollbackTag)
    if ((Get-GuardPlatformImageId $RollbackTag '') -cne $PreviousIndex -or
        (Get-GuardPlatformImageId $RollbackTag $Guard.Platform) -cne $Guard.Image) {
        throw 'Previous running image could not be preserved; no promotion attempted.'
    }
    $Recreate = $ComposeArgs + @('up','-d','--no-deps','--no-build','--pull','never','--force-recreate','cdp-guard')
    try {
        Invoke-GuardDocker @('image','tag',$CandidateId,'dtv-cdp-guard:local')
        Invoke-GuardDocker $Recreate
        if (-not (Wait-GuardHealth $CandidatePlatformId $Guard.Platform) -or
            (Get-GuardDockerValue @('container','inspect','--format','{{.Id}}','dtv-mcp-gateway')) -cne $GatewayId) {
            throw 'Guard health or unchanged gateway verification failed.'
        }
    } catch {
        try {
            Invoke-GuardDocker @('image','tag',$RollbackTag,'dtv-cdp-guard:local')
            Invoke-GuardDocker $Recreate
            if (-not (Wait-GuardHealth $Guard.Image $Guard.Platform)) { throw 'Rollback health failed.' }
        } catch {
            throw 'Guard promotion and rollback failed; inspect the CDP guard locally immediately.'
        }
        throw 'Guard promotion failed; previous guard image restored and healthy.'
    }
    $Retention=Release-GuardPromotionTag -Tag $RollbackTag -ImageId $PreviousIndex -ActiveId $CandidateId
    $ReviewRetention=Release-GuardPromotionTag -Tag $CandidateTag -ImageId $CandidateId -ActiveId $CandidateId
    Write-Output "CDP_GUARD_REFRESH_OK image=$CandidateId rollback=$Retention review=$ReviewRetention gateway_unchanged=true"
} finally {
    Remove-Item -LiteralPath $Override.FullName -Force
}
