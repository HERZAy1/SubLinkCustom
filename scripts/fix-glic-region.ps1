<#
  修复 Chrome 内置 Gemini（侧边栏 / Glic）"所在地区不可用"

  背景：当 IP 与 Google 账号地区都正确（如均为新加坡）时，Chrome 仍会复用上一次
  "不允许" 的缓存结果，并且 Chrome 自身的 variations 国家码可能被钉死为 cn。
  本脚本清掉拒绝缓存，并把 variations 国家码对齐到目标地区。

  用法（必须先完全退出 Chrome）：
      pwsh -File .\scripts\fix-glic-region.ps1                 # 执行修复
      pwsh -File .\scripts\fix-glic-region.ps1 -DryRun         # 只看会改什么，不落盘
      pwsh -File .\scripts\fix-glic-region.ps1 -Country sg     # 目标地区码，默认 sg
      pwsh -File .\scripts\fix-glic-region.ps1 -Restart        # 修完自动拉起 Chrome

  安全：改动前会把 Local State 与 Default\Preferences 备份到
        <User Data>\_glic_backup_<时间戳>\ ，改完会做 JSON 校验，失败自动回滚。
#>
[CmdletBinding()]
param(
    [string]$Country = 'sg',
    [switch]$DryRun,
    [switch]$Restart,
    # 直接改写 User Data\VariationsSeedV2 里的 country 字段（Local State 只是它的影子）
    [switch]$PatchSeedBlob,
    # 关闭 Chrome 的 QUIC/HTTP3 —— 节点 udp:false 时，UDP 会绕过代理直连
    [switch]$DisableQuic,
    # 强清 variations 种子缓存，逼 Chrome 完整重拉一次（地区结论跟着重算）
    [switch]$HardReset
)

$ErrorActionPreference = 'Stop'
$Country = $Country.ToLowerInvariant()

$base       = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
$prefsPath  = Join-Path $base 'Default\Preferences'
$statePath  = Join-Path $base 'Local State'

foreach ($p in @($prefsPath, $statePath)) {
    if (-not (Test-Path -LiteralPath $p)) { throw "找不到文件：$p" }
}

# ---- 1. Chrome 必须完全退出 ----
$chrome = Get-Process chrome -ErrorAction SilentlyContinue
if ($chrome -and -not $DryRun) {
    Write-Host "Chrome 仍在运行（$($chrome.Count) 个进程），Chrome 退出时会覆盖这些文件。" -ForegroundColor Yellow
    Write-Host "请先完全退出 Chrome（含所有窗口），然后重新运行本脚本。" -ForegroundColor Yellow
    exit 2
}

function Read-Text([string]$path) { [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) }
function Write-Text([string]$path, [string]$text) {
    [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding($false)))
}

$prefs = Read-Text $prefsPath
$state = Read-Text $statePath

# ---- 2. 计算改动 ----
$changes = New-Object System.Collections.Generic.List[object]

function Note($file, $desc, $before, $after) {
    $changes.Add([pscustomobject]@{ File = $file; 描述 = $desc; 之前 = $before; 之后 = $after })
}

# 2a. 清掉 Glic 的"上次不允许"缓存
$m = [regex]::Match($prefs, '"previously_not_allowed"\s*:\s*(true|false)\s*,?')
if ($m.Success) {
    Note 'Preferences' 'glic.previously_not_allowed（拒绝结果缓存）' $m.Value.TrimEnd(',') '<删除>'
    $prefs = $prefs.Remove($m.Index, $m.Length)
}

# 2b. 复位 Glic 启用状态，让 Chrome 重新判定
$m = [regex]::Match($prefs, '"profile_enablement"\s*:\s*\{[^{}]*\}\s*,?')
if ($m.Success) {
    Note 'Preferences' 'glic.profile_enablement（判定状态缓存）' $m.Value.TrimEnd(',') '<删除>'
    $prefs = $prefs.Remove($m.Index, $m.Length)
}

# 2c. 让文件结构保持合法（避免删出双逗号 / 尾逗号）
$prefs = [regex]::Replace($prefs, ',(\s*[}\]])', '$1')

# 2d. 兼容修复旧版本脚本可能写坏的两个键名（缺 variations_ 前缀）
$state = $state.Replace('"safe_seed_permanent_consistency_country"', '"variations_safe_seed_permanent_consistency_country"')
$state = $state.Replace('"safe_seed_session_consistency_country"',  '"variations_safe_seed_session_consistency_country"')

# 2e. variations 国家码：cn -> 目标地区
$patterns = @(
    @{ Key = 'variations_country' },
    @{ Key = 'variations_safe_seed_session_consistency_country' },
    @{ Key = 'variations_safe_seed_permanent_consistency_country' }
)
foreach ($p in $patterns) {
    $rx = '"' + [regex]::Escape($p.Key) + '"\s*:\s*"(\w+)"'
    $m = [regex]::Match($state, $rx)
    if ($m.Success -and $m.Groups[1].Value -ne $Country) {
        Note 'Local State' $p.Key $m.Groups[1].Value $Country
        $replacement = '"' + $p.Key + '":"' + $Country + '"'
        $state = $state.Remove($m.Index, $m.Length).Insert($m.Index, $replacement)
    }
}
$m = [regex]::Match($state, '"variations_permanent_consistency_country"\s*:\s*\[\s*"([^"]*)"\s*,\s*"(\w+)"\s*\]')
if ($m.Success -and $m.Groups[2].Value -ne $Country) {
    Note 'Local State' 'variations_permanent_consistency_country' "$($m.Groups[1].Value), $($m.Groups[2].Value)" "$($m.Groups[1].Value), $Country"
    $state = $state.Remove($m.Index, $m.Length).Insert($m.Index, "`"variations_permanent_consistency_country`":[`"$($m.Groups[1].Value)`",`"$Country`"]")
}

# 2f. 改写种子文件里的 country 字段（protobuf: 0x32 0x02 'xx' 与 0x3a 0x02 'xx'）
$seedBlobPlan = $null
if ($PatchSeedBlob) {
    $seedFile = Join-Path $base 'VariationsSeedV2'
    if (Test-Path -LiteralPath $seedFile) {
        $bytes = [IO.File]::ReadAllBytes($seedFile)
        $hits = @()
        for ($i = 2; $i -lt $bytes.Length - 1; $i++) {
            $prev2 = $bytes[$i - 2]; $prev1 = $bytes[$i - 1]
            if (($prev2 -eq 0x32 -or $prev2 -eq 0x3a) -and $prev1 -eq 0x02) {
                $cur = [Text.Encoding]::ASCII.GetString($bytes, $i, 2)
                $hits += [pscustomobject]@{ Index = $i; From = $cur }
            }
        }
        if ($hits.Count -gt 0) {
            foreach ($h in $hits) {
                if ($h.From -ne $Country) {
                    Note 'VariationsSeedV2' ("country 字段 @ offset " + $h.Index) $h.From $Country
                }
            }
            $seedBlobPlan = $hits
        }
    }
    else {
        Write-Host "未找到 $seedFile" -ForegroundColor Yellow
    }
}

# 2g. 关闭 QUIC（UDP/443 在 udp:false 的节点上会直连出走，泄漏真实 IP 所在国）
if ($DisableQuic) {
    if ($state -notmatch '"enabled_labs_experiments"') {
        $m = [regex]::Match($state, '"browser"\s*:\s*\{')
        if ($m.Success) {
            Note 'Local State' 'Chrome flags: 禁用 QUIC/HTTP3' '<未设置>' 'enable-quic@2'
            $state = $state.Insert($m.Index + $m.Length, '"enabled_labs_experiments":["enable-quic@2"],')
        }
    }
}

# 2g. 强清 variations 种子/一致性缓存，逼 Chrome 完整重拉种子
if ($HardReset) {
    $keys = @(
        'variations_sticky_studies', 'variations_last_fetch_time',
        'variations_seed_date', 'variations_seed_serial_number',
        'variations_safe_seed_date', 'variations_safe_seed_fetch_time',
        'variations_safe_seed_signature', 'variations_safe_seed_milestone',
        'variations_safe_seed_locale'
    )
    foreach ($k in $keys) {
        $rx = '"(?<key>' + [regex]::Escape($k) + ')"\s*:\s*("[^"]*"|\d+|true|false)\s*,?'
        $m = [regex]::Match($state, $rx)
        if ($m.Success) {
            Note 'Local State' ($k + '（种子缓存）') '<存在>' '<删除>'
            $state = $state.Remove($m.Index, $m.Length)
        }
    }
    $state = [regex]::Replace($state, ',(\s*[}\]])', '$1')
}

# ---- 3. 汇报 ----
if ($changes.Count -eq 0) {
    Write-Host '没有需要修改的内容（可能已经修过了）。' -ForegroundColor Green
    exit 0
}
Write-Host "`n计划改动：" -ForegroundColor Cyan
$changes | Format-Table -AutoSize -Wrap

if ($DryRun) { Write-Host 'DryRun 模式，未写入任何文件。' -ForegroundColor Yellow; exit 0 }

# ---- 4. 备份 + 写入 + 校验 ----
$backup = Join-Path $base ('_glic_backup_' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $backup -Force | Out-Null
Copy-Item -LiteralPath $prefsPath -Destination (Join-Path $backup 'Preferences') -Force
Copy-Item -LiteralPath $statePath -Destination (Join-Path $backup 'Local State') -Force
if ($seedBlobPlan) {
    Copy-Item -LiteralPath (Join-Path $base 'VariationsSeedV2') -Destination (Join-Path $backup 'VariationsSeedV2') -Force
}
Write-Host "已备份到：$backup"

try {
    $null = $prefs | ConvertFrom-Json
    $null = $state | ConvertFrom-Json
}
catch {
    Write-Host "改完的 JSON 校验失败，已放弃写入：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

Write-Text $prefsPath $prefs
Write-Text $statePath $state

if ($seedBlobPlan) {
    $seedFile = Join-Path $base 'VariationsSeedV2'
    $bytes = [IO.File]::ReadAllBytes($seedFile)
    $patched = 0
    foreach ($h in $seedBlobPlan) {
        $bytes[$h.Index]     = [byte][char]$Country[0]
        $bytes[$h.Index + 1] = [byte][char]$Country[1]
        $patched++
    }
    [IO.File]::WriteAllBytes($seedFile, $bytes)
    Write-Host "已改写 VariationsSeedV2 中 $patched 处 country 字段 -> '$Country'" -ForegroundColor Green
}

Write-Host '已写入。' -ForegroundColor Green

Write-Host @'

接下来（按顺序）：
  1. 打开 Chrome → 设置 → 语言 → 添加「英语（美国）」并设为「以这种语言显示 Chrome」。
     （Google 官方要求：使用 Chrome 中的 Gemini 需把 Chrome 语言设为英语（美国））
  2. 完全退出 Chrome 再启动（让 variations 重新拉取种子，这次由国家码 sg 判定）。
  3. 点地址栏右侧的 Gemini 图标，看侧边栏是否还能进入。
  4. 若仍提示地区不可用：把 Chrome 语言设置还原后，改用 gemini.google.com 网页版，
     或换一个 Google 账号（账号本身的功能开放批次也可能不同）。
'@ -ForegroundColor Cyan

if ($Restart) {
    Start-Process 'chrome.exe' -ErrorAction SilentlyContinue
    Write-Host '已尝试重新启动 Chrome。' -ForegroundColor Green
}
