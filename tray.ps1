#Requires -Version 5.1
param([switch]$Verify, [switch]$PreferBuilt)

$ErrorActionPreference = 'Stop'
$appName = '局域网窗口共享'
$appVersion = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version

if ($PreferBuilt -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'Build.ps1') -PathType Leaf) -and
    $appVersion -match '\A[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)*\z') {
    $release = Join-Path $PSScriptRoot "dist\LanWindowReview-$appVersion"
    $required = @('Start.cmd', 'tray.ps1', 'host.mjs', 'package.json',
        'bin/node.exe', 'bin/lan-window-media.exe', 'bin/lan-window-rtc.exe',
        'host/certificate.ps1', 'host/control.mjs', 'host/library.mjs', 'host/wire.mjs', 'host/startup.mjs',
        'web/index.html', 'web/styles.css', 'web/app.js', 'web/stream.js', 'web/controls.js',
        'node_modules/qrcode-generator/package.json', 'node_modules/qrcode-generator/dist/qrcode.mjs')
    if (!($required | Where-Object { !(Test-Path -LiteralPath (Join-Path $release $_) -PathType Leaf) })) {
        try {
            $builtVersion = (Get-Content -LiteralPath (Join-Path $release 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
        } catch { $builtVersion = $null }
        if ($builtVersion -ceq $appVersion) {
            & (Join-Path $release 'tray.ps1') -Verify:$Verify
            if ($Verify) { exit $LASTEXITCODE }
            return
        }
    }
}

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()

$nodePath = Join-Path $PSScriptRoot 'bin\node.exe'
if (!(Test-Path -LiteralPath $nodePath)) {
    if ($Verify) { throw '随包 Node.js 文件不存在。' }
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
    if (!$nodeCommand) {
        [void][Windows.Forms.MessageBox]::Show('请解压并使用完整的 Windows 运行包，或在源码目录安装 Node.js 22 以上版本。', $appName)
        exit 1
    }
    $nodePath = $nodeCommand.Source
}

if ($Verify) {
    Write-Output "Lan Window Review $appVersion"
    Write-Output "Node.js $nodePath"
    & $nodePath --version
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & $nodePath --check (Join-Path $PSScriptRoot 'host.mjs')
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    foreach ($name in @('lan-window-media.exe', 'lan-window-rtc.exe')) {
        $nativePath = Join-Path $PSScriptRoot "bin\$name"
        & $nativePath --version
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    exit 0
}

$created = $false
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$activationCreated = $false
$activation = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::AutoReset,
    "Local\LanWindowReview-Show-$userSid", [ref]$activationCreated)
$mutex = [Threading.Mutex]::new($true, "Local\LanWindowReview-$userSid", [ref]$created)
if (!$created) {
    if ($activationCreated) {
        [void][Windows.Forms.MessageBox]::Show('已有共享面板在任务栏通知区域运行，请从那里打开。', $appName)
    } else {
        [void]$activation.Set()
    }
    $activation.Dispose()
    $mutex.Dispose()
    exit
}

$startInfo = [Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName = $nodePath
$startInfo.Arguments = '"' + (Join-Path $PSScriptRoot 'host.mjs') + '"'
$startInfo.WorkingDirectory = $PSScriptRoot
$startInfo.UseShellExecute = $false
$startInfo.CreateNoWindow = $true
$startInfo.RedirectStandardInput = $true
$startInfo.RedirectStandardOutput = $true
$startInfo.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
$script:hostProcess = $null
$script:readTask = $null
$script:hostState = $null
$script:interfaces = @()
$script:windows = @()
$script:audioDevices = @()
$script:deviceKey = ''
$script:grantKey = ''
$script:lastQr = ''
$script:quitting = $false
$script:shareAction = ''
$script:pairCodeBusy = $false
$script:startupRetry = $false
$script:networkAddress = ''
$script:networkKnown = $false
$script:networkRequired = $false
$script:resumeAfterNetwork = $false
$script:pendingWindow = $null
$script:pressedChoice = $null

function Send-HostCommand($Value) {
    try {
        if (!$script:hostProcess -or $script:hostProcess.HasExited) { throw '本机服务已停止。' }
        $json = ConvertTo-Json $Value -Compress -Depth 6
        $bytes = [Text.Encoding]::UTF8.GetBytes($json + "`n")
        $pipe = $script:hostProcess.StandardInput.BaseStream
        $pipe.Write($bytes, 0, $bytes.Length)
        $pipe.Flush()
    } catch {
        if (!$script:quitting) { Set-StartupUnavailable '本机服务已停止。点「重试启动」可重新连接。' }
    }
}


$form = [Windows.Forms.Form]::new()
$form.Text = "$appName $appVersion"
$form.Icon = [Drawing.SystemIcons]::Application
$form.Font = [Drawing.Font]::new('Microsoft YaHei UI', 10)
$form.ClientSize = [Drawing.Size]::new(860, 540)
$form.MinimumSize = [Drawing.Size]::new(630, 420)
$form.AutoScaleMode = 'Dpi'
$form.AutoScaleDimensions = [Drawing.SizeF]::new(96, 96)
$form.StartPosition = 'CenterScreen'

$paper = [Drawing.SystemColors]::Window
$ink = [Drawing.SystemColors]::WindowText
$mutedInk = [Drawing.Color]::FromArgb(77, 89, 111)
$accent = [Drawing.Color]::FromArgb(36, 73, 177)
$accentInk = [Drawing.Color]::White
$shell = [Drawing.Color]::FromArgb(244, 246, 250)
if ([Windows.Forms.SystemInformation]::HighContrast) {
    $mutedInk = $ink
    $accent = [Drawing.SystemColors]::Highlight
    $accentInk = [Drawing.SystemColors]::HighlightText
    $shell = [Drawing.SystemColors]::Control
}
$form.BackColor = $shell
$form.ForeColor = $ink
$titleFont = [Drawing.Font]::new($form.Font.FontFamily, 17, [Drawing.FontStyle]::Bold)
$sectionFont = [Drawing.Font]::new($form.Font.FontFamily, 12, [Drawing.FontStyle]::Bold)
$codeFont = [Drawing.Font]::new($form.Font.FontFamily, 20, [Drawing.FontStyle]::Bold)
$tips = [Windows.Forms.ToolTip]::new()

function New-Grid([int]$Columns = 1, [switch]$Fill) {
    $grid = [Windows.Forms.TableLayoutPanel]::new()
    $grid.ColumnCount = $Columns
    $grid.Dock = if ($Fill) { 'Fill' } else { 'Top' }
    $grid.AutoSize = !$Fill
    $grid.AutoSizeMode = 'GrowAndShrink'
    $grid.Margin = [Windows.Forms.Padding]::new(0)
    return $grid
}

function Add-Row($Grid, $Child) {
    $row = $Grid.RowCount
    $Grid.RowCount = $row + 1
    [void]$Grid.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
    $Grid.Controls.Add($Child, 0, $row)
}

function New-Text([string]$Text, [int]$Height = 23, [switch]$Quiet) {
    $label = [Windows.Forms.Label]::new()
    $label.Text = $Text
    $label.AutoEllipsis = $true
    $label.Height = $Height
    $label.Dock = 'Fill'
    $label.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 5)
    if ($Quiet) { $label.ForeColor = $mutedInk }
    return $label
}

function New-Heading([string]$Text) {
    $label = New-Text $Text 29
    $label.Font = $sectionFont
    $label.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 8)
    return $label
}

function New-Button([string]$Text) {
    $button = [Windows.Forms.Button]::new()
    $button.Text = $Text
    $button.AutoSize = $true
    $button.AutoSizeMode = 'GrowAndShrink'
    $button.MinimumSize = [Drawing.Size]::new(0, 33)
    $button.Padding = [Windows.Forms.Padding]::new(10, 2, 10, 2)
    $button.Margin = [Windows.Forms.Padding]::new(0, 0, 7, 0)
    return $button
}

function Set-Primary($Button, [bool]$Primary) {
    if ($Primary) {
        $Button.FlatStyle = 'Flat'
        $Button.UseVisualStyleBackColor = $false
        $Button.FlatAppearance.BorderColor = $accent
        $Button.BackColor = $accent
        $Button.ForeColor = $accentInk
    } else {
        $Button.FlatStyle = 'Standard'
        $Button.BackColor = [Drawing.SystemColors]::Control
        $Button.ForeColor = $ink
        $Button.UseVisualStyleBackColor = $true
    }
}

function New-Actions {
    $row = [Windows.Forms.FlowLayoutPanel]::new()
    $row.AutoSize = $true
    $row.AutoSizeMode = 'GrowAndShrink'
    $row.Dock = 'Top'
    $row.Margin = [Windows.Forms.Padding]::new(0, 5, 0, 7)
    return $row
}

function New-Choice([string]$Name) {
    $choice = [Windows.Forms.ComboBox]::new()
    $choice.DropDownStyle = 'DropDownList'
    $choice.Dock = 'Fill'
    $choice.Margin = [Windows.Forms.Padding]::new(0, 3, 0, 7)
    $choice.AccessibleName = $Name
    $choice.MaxDropDownItems = 12
    return $choice
}

function Set-Choice($Control, [string[]]$Names, [int]$Index) {
    $Control.BeginUpdate()
    try {
        $Control.Items.Clear()
        $dropdownWidth = [Math]::Max($Control.Width, 280)
        foreach ($name in $Names) {
            [void]$Control.Items.Add($name)
            $width = [Windows.Forms.TextRenderer]::MeasureText($name, $Control.Font).Width + 35
            $dropdownWidth = [Math]::Max($dropdownWidth, [Math]::Min($width, 650))
        }
        $Control.DropDownWidth = $dropdownWidth
        if ($Names.Count -gt 0) {
            $Control.SelectedIndex = [Math]::Max(0, [Math]::Min($Names.Count - 1, $Index))
        }
    } finally { $Control.EndUpdate() }
}

$layout = New-Grid -Fill
$layout.Padding = [Windows.Forms.Padding]::new(18, 13, 18, 11)
$layout.RowCount = 4
[void]$layout.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
$form.Controls.Add($layout)

$header = New-Grid 2
$header.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 10)
[void]$header.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
[void]$header.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
$title = New-Text '窗口共享' 37
$title.Font = $titleFont
$shareStatus = New-Text '正在启动' 37
$shareStatus.AutoSize = $true
$shareStatus.TextAlign = 'MiddleRight'
$shareStatus.ForeColor = $mutedInk
$header.Controls.Add($title, 0, 0)
$header.Controls.Add($shareStatus, 1, 0)
$layout.Controls.Add($header, 0, 0)

$approval = New-Grid 2
$approval.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 10)
$approval.BackColor = $paper
$approval.Padding = [Windows.Forms.Padding]::new(10, 5, 5, 5)
[void]$approval.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
[void]$approval.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
$approvalText = New-Text '' 32
$approvalText.TextAlign = 'MiddleLeft'
$approvalActions = New-Actions
$approvalActions.Margin = [Windows.Forms.Padding]::new(0)
$approve = New-Button '批准接手'
$deny = New-Button '拒绝'
$approvalActions.Controls.AddRange(@($approve, $deny))
$approval.Controls.Add($approvalText, 0, 0)
$approval.Controls.Add($approvalActions, 1, 0)
$approval.Visible = $false
$layout.Controls.Add($approval, 0, 1)

$tabs = [Windows.Forms.TabControl]::new()
$tabs.Dock = 'Fill'
$tabs.Padding = [Drawing.Point]::new(14, 5)
$tabs.Margin = [Windows.Forms.Padding]::new(0)
$tabs.AccessibleName = '共享面板导航'
$layout.Controls.Add($tabs, 0, 2)

function New-Page([string]$Name) {
    $tab = [Windows.Forms.TabPage]::new($Name)
    $tab.BackColor = $paper
    $tab.ForeColor = $ink
    $tab.Padding = [Windows.Forms.Padding]::new(16, 14, 16, 14)
    $tab.AutoScroll = $true
    $tabs.TabPages.Add($tab)
    return $tab
}

$sharePage = New-Page '共享'
$devicePage = New-Page '设备'
$mediaPage = New-Page '原片'
$settingsPage = New-Page '设置'

$shareColumns = New-Grid 2
[void]$shareColumns.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 52))
[void]$shareColumns.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 48))
$sharePage.Controls.Add($shareColumns)
$task = New-Grid
$task.Margin = [Windows.Forms.Padding]::new(0, 0, 20, 0)
$shareColumns.Controls.Add($task, 0, 0)
$taskHeading = New-Heading '共享窗口'
Add-Row $task $taskHeading
$windowSelectRow = New-Grid 2
[void]$windowSelectRow.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
[void]$windowSelectRow.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
$windowChoice = [Windows.Forms.ListView]::new()
$windowChoice.Dock = 'Fill'
$windowChoice.View = 'Details'
$windowChoice.HeaderStyle = 'None'
$windowChoice.FullRowSelect = $true
$windowChoice.MultiSelect = $false
$windowChoice.Activation = 'OneClick'
$windowChoice.ShowItemToolTips = $true
$windowChoice.HideSelection = $false
$windowChoice.MinimumSize = [Drawing.Size]::new(0, 150)
$windowChoice.Height = 150
$windowChoice.AccessibleName = '选择要共享的窗口'
$windowChoice.AccessibleDescription = '点一个窗口即开始共享。也可用方向键选中后按 Enter。'
$windowChoice.Enabled = $false
[void]$windowChoice.Columns.Add('窗口')
$windowChoice.Add_SizeChanged({ $windowChoice.Columns[0].Width = [Math]::Max(0, $windowChoice.ClientSize.Width - [Windows.Forms.SystemInformation]::VerticalScrollBarWidth) })
$windowChoice.Margin = [Windows.Forms.Padding]::new(0, 3, 8, 7)
$refresh = New-Button '刷新'
$refresh.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 6)
$windowSelectRow.Controls.Add($windowChoice, 0, 0)
$windowSelectRow.Controls.Add($refresh, 1, 0)
$windowSelectRow.Visible = $false
$currentWindow = New-Text '' 35
$currentWindow.Font = $sectionFont
$currentWindow.Visible = $false
Add-Row $task $currentWindow
$allowWindowSwitch = [Windows.Forms.CheckBox]::new()
$allowWindowSwitch.Text = '允许手机切换窗口'
$allowWindowSwitch.Height = 28
$allowWindowSwitch.Dock = 'Fill'
$allowWindowSwitch.Margin = [Windows.Forms.Padding]::new(0, 5, 0, 0)
$allowWindowSwitch.AccessibleDescription = '允许当前控制设备查看并切换本机应用窗口。'
Add-Row $task $allowWindowSwitch
$windowSwitchScope = New-Text '共享成功后，下次启动会记住所选窗口和这项切换权限。' 40 -Quiet
Add-Row $task $windowSwitchScope
$startupHint = New-Text '正在查找上次共享的窗口…' 39 -Quiet
Add-Row $task $startupHint
Add-Row $task $windowSelectRow
$networkNotice = New-Text '' 34 -Quiet
$networkNotice.Visible = $false
Add-Row $task $networkNotice
$chooseNetwork = [Windows.Forms.LinkLabel]::new()
$chooseNetwork.Text = '打开网络设置'
$chooseNetwork.LinkColor = $accent
$chooseNetwork.VisitedLinkColor = $accent
$chooseNetwork.AutoSize = $true
$chooseNetwork.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 8)
$chooseNetwork.Visible = $false
Add-Row $task $chooseNetwork

$shareActions = New-Actions
$toggleShare = New-Button '结束共享'
$toggleShare.MinimumSize = [Drawing.Size]::new(126, 37)
$toggleShare.Visible = $false
$toggleShare.Enabled = $false
$retryStartup = New-Button '重试启动'
$retryStartup.Visible = $false
$shareActions.Controls.AddRange(@($toggleShare, $retryStartup))
Add-Row $task $shareActions
$controlStatus = New-Text '' 39 -Quiet
$controlStatus.Visible = $false
Add-Row $task $controlStatus

$phone = New-Grid
$phone.Padding = [Windows.Forms.Padding]::new(10, 0, 0, 0)
$shareColumns.Controls.Add($phone, 1, 0)
Add-Row $phone (New-Heading '手机连接')
$phoneStatus = New-Text '共享就绪后显示连接地址和配对码。' 46 -Quiet
Add-Row $phone $phoneStatus

$addressBlock = New-Grid
Add-Row $addressBlock (New-Text '连接地址' 21)
$addressRow = New-Grid 2
[void]$addressRow.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
[void]$addressRow.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
$address = [Windows.Forms.TextBox]::new()
$address.ReadOnly = $true
$address.Dock = 'Fill'
$address.Margin = [Windows.Forms.Padding]::new(0, 3, 7, 6)
$address.AccessibleName = '手机连接地址'
$copy = New-Button '复制地址'
$copy.Margin = [Windows.Forms.Padding]::new(0)
$copy.Enabled = $false
$addressRow.Controls.Add($address, 0, 0)
$addressRow.Controls.Add($copy, 1, 0)
Add-Row $addressBlock $addressRow
$addressBlock.Visible = $false
Add-Row $phone $addressBlock

$pairingBox = New-Grid 2
$pairingBox.Margin = [Windows.Forms.Padding]::new(0, 10, 0, 3)
[void]$pairingBox.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('AutoSize'))
[void]$pairingBox.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
$qrImage = [Windows.Forms.PictureBox]::new()
$qrImage.Size = [Drawing.Size]::new(116, 116)
$qrImage.SizeMode = 'Zoom'
$qrImage.Margin = [Windows.Forms.Padding]::new(0, 0, 12, 1)
$qrImage.AccessibleName = '手机配对二维码'
$qrImage.TabStop = $false
$pairingBox.Controls.Add($qrImage, 0, 0)
$codeBlock = New-Grid
$qrInstruction = New-Text '扫码，或手动输入配对码' 40 -Quiet
Add-Row $codeBlock $qrInstruction
$codeLabel = New-Text '' 43
$codeLabel.Font = $codeFont
$codeLabel.AccessibleName = '六位配对码'
Add-Row $codeBlock $codeLabel
Add-Row $codeBlock (New-Text '一次配对有效' 23 -Quiet)
$pairingBox.Controls.Add($codeBlock, 1, 0)
$pairingBox.Visible = $false
Add-Row $phone $pairingBox

$pairActions = New-Actions
$newCode = New-Button '添加设备'
$newCode.Enabled = $false
$pairActions.Controls.Add($newCode)
$pairActions.Visible = $false
Add-Row $phone $pairActions
$phoneTrust = [Windows.Forms.LinkLabel]::new()
$phoneTrust.Text = '首次连接需要信任证书'
$phoneTrust.AutoSize = $true
$phoneTrust.LinkColor = $accent
$phoneTrust.VisitedLinkColor = $accent
$phoneTrust.Margin = [Windows.Forms.Padding]::new(0, 5, 0, 0)
$phoneTrust.Visible = $false
Add-Row $phone $phoneTrust

function New-ListPage($Page, [string]$Heading, [string]$EmptyText, [string]$AccessibleName, $ActionRow) {
    $listLayout = New-Grid -Fill
    $listLayout.RowCount = 4
    [void]$listLayout.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
    [void]$listLayout.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
    [void]$listLayout.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
    [void]$listLayout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
    [void]$listLayout.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
    $Page.Controls.Add($listLayout)
    $listLayout.Controls.Add((New-Heading $Heading), 0, 0)
    $empty = New-Text $EmptyText 28 -Quiet
    $listLayout.Controls.Add($empty, 0, 1)
    $list = [Windows.Forms.ListBox]::new()
    $list.Dock = 'Fill'
    $list.IntegralHeight = $false
    $list.HorizontalScrollbar = $true
    $list.AccessibleName = $AccessibleName
    $list.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 6)
    $list.Visible = $false
    $listLayout.Controls.Add($list, 0, 2)
    $listLayout.Controls.Add($ActionRow, 0, 3)
    return @{ List = $list; Empty = $empty }
}

$deviceActions = New-Actions
$transferControl = New-Button '移交控制'
$transferControl.Enabled = $false
$revoke = New-Button '撤销配对'
$revoke.Enabled = $false
$deviceActions.Controls.AddRange(@($transferControl, $revoke))
$deviceList = New-ListPage $devicePage '已配对设备' '还没有已配对设备。请在「共享」页打开手机连接。' '已配对设备' $deviceActions
$devices = $deviceList.List
$deviceEmpty = $deviceList.Empty
$policyPanel = New-Grid
$policyPanel.Margin = [Windows.Forms.Padding]::new(0, 10, 0, 0)
Add-Row $policyPanel (New-Text '多设备同时在线时的接管方式' 21)
$controlPolicyChoice = New-Choice '多设备同时在线时的接管方式'
Set-Choice $controlPolicyChoice @('直接接管（已配对设备点一下即切换，默认）', '需要批准（由电脑端或当前控制设备同意）') 0
Add-Row $policyPanel $controlPolicyChoice
$deviceListLayout = $devicePage.Controls[0]
$deviceListLayout.RowCount = 5
[void]$deviceListLayout.RowStyles.Add([Windows.Forms.RowStyle]::new('AutoSize'))
$deviceListLayout.Controls.Add($policyPanel, 0, 4)

$grantActions = New-Actions
$addFile = New-Button '添加视频'
$addFolder = New-Button '添加导出目录'
$removeGrant = New-Button '撤销授权'
$removeGrant.Enabled = $false
$grantActions.Controls.AddRange(@($addFile, $addFolder, $removeGrant))
$grantList = New-ListPage $mediaPage '已授权的原片' '添加视频或导出目录后，手机可以播放原始文件。' '已授权的原片或目录' $grantActions
$grants = $grantList.List
$grantEmpty = $grantList.Empty

$settings = New-Grid 2
[void]$settings.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 51))
[void]$settings.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 49))
$settingsPage.Controls.Add($settings)
$network = New-Grid
$network.Margin = [Windows.Forms.Padding]::new(0, 0, 20, 0)
$settings.Controls.Add($network, 0, 0)
Add-Row $network (New-Heading '连接与证书')
$networkLabel = New-Text '手机所在的局域网' 21
Add-Row $network $networkLabel
$interfaceChoice = New-Choice '手机所在的局域网'
Add-Row $network $interfaceChoice
$networkActions = New-Actions
$refreshNetwork = New-Button '刷新网络'
$certificate = New-Button '打开信任证书位置'
$certificate.Enabled = $false
$networkActions.Controls.AddRange(@($refreshNetwork, $certificate))
Add-Row $network $networkActions
Add-Row $network (New-Text '开始共享后可获取证书。把证书装到手机并设为信任，再打开连接地址。' 57 -Quiet)

$audioSettings = New-Grid
$audioSettings.Padding = [Windows.Forms.Padding]::new(10, 0, 0, 0)
$settings.Controls.Add($audioSettings, 1, 0)
Add-Row $audioSettings (New-Heading 'Windows 声音')
Add-Row $audioSettings (New-Text '本机输出设备' 21)
$speaker = New-Choice 'Windows 本机输出设备'
Add-Row $audioSettings $speaker
Add-Row $audioSettings (New-Text '远端听到的应用声源' 21)
$source = New-Choice '远端听到的应用声源'
$source.Enabled = $false
Add-Row $audioSettings $source
$audioStatusLine = New-Text '' 35 -Quiet
$audioStatusLine.Visible = $false
Add-Row $audioSettings $audioStatusLine
$audioActions = New-Actions
$recover = New-Button '恢复上次声音设置'
$recover.Enabled = $false
$audioActions.Controls.Add($recover)
Add-Row $audioSettings $audioActions

$notice = New-Text '' 32 -Quiet
$notice.Margin = [Windows.Forms.Padding]::new(0, 6, 0, 0)
$notice.TextAlign = 'MiddleLeft'
$notice.Visible = $false
$notice.AccessibleName = '操作反馈'
$layout.Controls.Add($notice, 0, 3)
$notice.Add_TextChanged({
    $notice.Visible = [bool]$notice.Text
    $tips.SetToolTip($notice, $notice.Text)
})

$tray = [Windows.Forms.NotifyIcon]::new()
$tray.Icon = $form.Icon
$tray.Text = $appName
$tray.Visible = $true
$menu = [Windows.Forms.ContextMenuStrip]::new()
$openItem = $menu.Items.Add('打开共享面板')
$stopItem = $menu.Items.Add('结束共享')
$stopItem.Enabled = $false
[void]$menu.Items.Add([Windows.Forms.ToolStripSeparator]::new())
$exitItem = $menu.Items.Add('退出程序')
$tray.ContextMenuStrip = $menu

function Show-Panel {
    $form.Show()
    if ($form.WindowState -eq 'Minimized') { $form.WindowState = 'Normal' }
    $form.Activate()
}


function Find-WindowIndex([string]$Id, [int]$ProcessId = 0) {
    if (!$Id) { return -1 }
    for ($index = 0; $index -lt $script:windows.Count; $index++) {
        $window = $script:windows[$index]
        if ($window.id -eq $Id -and (!$ProcessId -or $window.pid -eq $ProcessId)) { return $index }
    }
    return -1
}

function Paint-State($state) {
    $previous = $script:hostState
    $script:hostState = $state
    $sharing = [bool]$state.sharing
    if ((($script:shareAction -in @('start', 'resume')) -and $sharing) -or ($script:shareAction -eq 'stop' -and !$sharing)) {
        $script:shareAction = ''
        $notice.Text = ''
    }
    $busy = [bool]$script:shareAction
    if (!$sharing) {
        $script:pairCodeBusy = $false
        if ($previous.sharing) { $allowWindowSwitch.Checked = $false }
    }

    $shareStatus.Text = if ($script:shareAction -eq 'resume') { '正在恢复共享' }
        elseif ($script:shareAction -eq 'start') { '正在开始共享' }
        elseif ($script:shareAction -eq 'stop') { '正在结束共享' }
        elseif (!$sharing) { '尚未共享' }
        elseif ($state.switching) { '正在切换窗口' }
        elseif ($state.windowState -eq 'closed') { '共享窗口已关闭' }
        elseif ($state.windowState -eq 'minimized') { '共享窗口已最小化' }
        elseif ($state.windowState -eq 'locked') { 'Windows 已锁屏' }
        else { '正在共享' }
    $shareStatus.ForeColor = if ($sharing) { $accent } else { $mutedInk }

    $requiresNetwork = !$sharing -and !$busy -and ($script:networkRequired -or ($script:networkKnown -and !$script:interfaces.Count))
    $taskHeading.Text = if ($sharing -or $busy) { '共享窗口' } else { '点一个窗口开始共享' }
    $windowSelectRow.Visible = !$sharing -and $script:shareAction -ne 'resume' -and [bool]$state.captureAvailable
    $windowChoice.Visible = $script:windows.Count -gt 0
    $startupHint.Visible = !$sharing -and ($busy -or !$script:windows.Count -or !$state.captureAvailable)
    $startupHint.Text = if ($script:shareAction -eq 'resume') { '正在查找上次共享的窗口和局域网…' }
        elseif ($script:shareAction -eq 'start') { '正在开启所选窗口…' }
        elseif (!$state.captureAvailable) { '暂时无法列出 Windows 窗口。' }
        else { '打开要共享的应用后，点「刷新」。' }
    $currentWindow.Visible = $sharing
    $currentWindow.Text = [string]$state.selected
    $tips.SetToolTip($currentWindow, $currentWindow.Text)
    if ($sharing) {
        $allowWindowSwitch.Checked = [bool]$state.windowSwitchAllowed
        $sourceIndex = 1 + (Find-WindowIndex $state.audioSourceId)
        if ($sourceIndex -lt $source.Items.Count -and $source.SelectedIndex -ne $sourceIndex) { $source.SelectedIndex = $sourceIndex }
    }
    $allowWindowSwitch.Enabled = !$sharing -and !$busy -and [bool]$state.captureAvailable
    $windowSwitchScope.Text = if (!$sharing) { '共享成功后，下次启动会记住所选窗口和这项切换权限。' }
        elseif ($state.windowSwitchAllowed) { '本次共享允许控制设备切换窗口。' }
        else { '本次共享仅允许操作当前窗口。' }
    $toggleShare.Text = if ($script:shareAction -eq 'stop') { '正在结束…' } else { '结束共享' }
    $toggleShare.Visible = $sharing
    $toggleShare.Enabled = $sharing -and !$busy
    $retryStartup.Visible = !$sharing -and !$busy -and $script:startupRetry
    $windowChoice.Enabled = !$sharing -and !$busy -and !$requiresNetwork -and [bool]$state.captureAvailable
    $interfaceChoice.Enabled = !$sharing -and !$busy
    $refresh.Enabled = !$busy
    $refreshNetwork.Enabled = !$busy
    $source.Enabled = $sharing
    $networkNotice.Visible = $requiresNetwork
    $networkNotice.Text = if ($script:interfaces.Count -and $script:pendingWindow) { '选好网络后会继续共享刚才点选的窗口。' }
        elseif ($script:interfaces.Count -and $script:resumeAfterNetwork) { '选好网络后会恢复上次共享的窗口。' }
        elseif ($script:interfaces.Count) { '请选择手机所在的局域网。' }
        else { '连上手机所在的局域网后，点「刷新网络」。' }
    $chooseNetwork.Visible = $requiresNetwork
    $networkLabel.Text = if ($requiresNetwork -and ($script:pendingWindow -or $script:resumeAfterNetwork)) { '选择网络并继续共享' }
        else { '手机所在的局域网' }

    $hasAddress = $sharing -and [bool]$state.url
    $addressBlock.Visible = $hasAddress
    $address.Text = [string]$state.url
    $copy.Enabled = $hasAddress
    $certificate.Enabled = [bool]$state.trustRootPath
    $phoneTrust.Visible = $sharing -and [bool]$state.trustRootPath
    $incomingDevices = @($state.devices | Where-Object { $_ })
    $hasCode = $sharing -and [bool]$state.code
    if ($state.code -ne $previous.code -or $state.codeExpiresAt -ne $previous.codeExpiresAt) { $script:pairCodeBusy = $false }
    if ($state.qr -ne $script:lastQr) {
        if ($qrImage.Image) { $qrImage.Image.Dispose(); $qrImage.Image = $null }
        if ($state.qr -like 'data:image/gif;base64,*') {
            $bytes = [Convert]::FromBase64String($state.qr.Substring(22))
            $buffer = [IO.MemoryStream]::new($bytes)
            try {
                $image = [Drawing.Image]::FromStream($buffer)
                try { $qrImage.Image = [Drawing.Bitmap]::new($image) }
                finally { $image.Dispose() }
            } finally { $buffer.Dispose() }
        }
        $script:lastQr = [string]$state.qr
    }
    $pairingBox.Visible = $hasCode
    $qrImage.Visible = $hasCode -and $null -ne $qrImage.Image
    $qrInstruction.Text = if ($qrImage.Image) { '扫码，或手动输入配对码' } else { '在手机页面输入配对码' }
    $codeLabel.Text = [string]$state.code
    $pairActions.Visible = $sharing
    $newCode.Enabled = $sharing -and !$script:shareAction -and !$script:pairCodeBusy
    $newCode.Text = if ($script:pairCodeBusy) { '正在生成配对码…' }
        elseif ($hasCode) { '换一个配对码' }
        else { '添加设备' }
    $wantAddPrimary = !$hasCode -and $newCode.Enabled
    if ($wantAddPrimary -ne ($newCode.FlatStyle -eq 'Flat')) { Set-Primary $newCode $wantAddPrimary }
    $phoneStatus.Visible = !$hasCode
    $phoneStatus.Text = if (!$sharing) { '共享就绪后显示连接地址和配对码。' }
        elseif ($incomingDevices.Count) { '已配对的设备可以直接打开连接地址。' }
        else { '点「添加设备」生成一次性配对码。' }

    $approval.Visible = [bool]$state.pendingOwner
    $approvalText.Text = if ($state.pendingOwner) { $state.pendingOwner + ' 请求接手控制。' } else { '' }
    $tips.SetToolTip($approvalText, $approvalText.Text)
    $onlineCount = if ($null -ne $state.onlineCount) { [int]$state.onlineCount } else { @($incomingDevices | Where-Object { $_.online }).Count }
    $controlStatus.Visible = $sharing
    $controlStatus.Text = if ($state.ownerName) {
        if ($onlineCount -gt 1) { "$($state.ownerName) 正在控制 · 共 $onlineCount 台设备在线" } else { "$($state.ownerName) 正在控制" }
    } elseif ($onlineCount -gt 0) {
        "共 $onlineCount 台设备在线观看"
    } else {
        '等待手机连接'
    }
    $tips.SetToolTip($controlStatus, $controlStatus.Text)
    $policyIndex = if ($state.controlPolicy -eq 'approve') { 1 } else { 0 }
    if ($controlPolicyChoice.SelectedIndex -ne $policyIndex) { $controlPolicyChoice.SelectedIndex = $policyIndex }
    $stopItem.Enabled = $sharing -and !$script:shareAction
    $tray.Text = if ($sharing) { '局域网窗口共享 · 正在共享' } else { $appName }
    $recover.Enabled = [bool]$state.muteRecovery
    $audioStatusLine.Text = if ($state.audioReason) { [string]$state.audioReason }
        elseif ($state.muteRecovery) { '有上次未恢复的声音设置。' }
        elseif ($state.muted) { '选中的输出设备已被远端播放设置静音。' }
        else { '' }
    $audioStatusLine.Visible = [bool]$audioStatusLine.Text
    $tips.SetToolTip($audioStatusLine, $audioStatusLine.Text)
    if ($state.nativeMessage) { $notice.Text = $state.nativeMessage }

    $currentDevices = ($incomingDevices | ForEach-Object { $_.id + ':' + $_.online + ':' + $_.isOwner + ':' + $_.isPending + ':' + $_.name }) -join '|'
    if ($currentDevices -ne $script:deviceKey) {
        $keep = if ($devices.SelectedIndex -ge 0) { $previous.devices[$devices.SelectedIndex].id } else { '' }
        $devices.BeginUpdate()
        try {
            $devices.Items.Clear()
            foreach ($item in $incomingDevices) {
                $prefix = if ($item.isOwner) { '控制中  ' } elseif ($item.isPending) { '申请中  ' } elseif ($item.online) { '在线    ' } else { '离线    ' }
                [void]$devices.Items.Add($prefix + $item.name)
            }
            $index = [array]::IndexOf(@($incomingDevices | ForEach-Object id), $keep)
            if ($index -ge 0) { $devices.SelectedIndex = $index }
        } finally { $devices.EndUpdate() }
        $script:deviceKey = $currentDevices
    }
    $devices.Visible = $incomingDevices.Count -gt 0
    $deviceEmpty.Visible = !$incomingDevices.Count
    $selectedDevice = if ($devices.SelectedIndex -ge 0 -and $devices.SelectedIndex -lt $incomingDevices.Count) { $incomingDevices[$devices.SelectedIndex] } else { $null }
    $revoke.Enabled = $null -ne $selectedDevice
    $transferControl.Enabled = $sharing -and ($null -ne $selectedDevice) -and [bool]$selectedDevice.online -and ![bool]$selectedDevice.isOwner

    $incomingGrants = @($state.grants | Where-Object { $_ })
    $currentGrants = ($incomingGrants | ForEach-Object id) -join '|'
    if ($currentGrants -ne $script:grantKey) {
        $keep = if ($grants.SelectedIndex -ge 0) { $previous.grants[$grants.SelectedIndex].id } else { '' }
        $grants.BeginUpdate()
        try {
            $grants.Items.Clear()
            foreach ($item in $incomingGrants) { [void]$grants.Items.Add($item.path) }
            $index = [array]::IndexOf(@($incomingGrants | ForEach-Object id), $keep)
            if ($index -ge 0) { $grants.SelectedIndex = $index }
        } finally { $grants.EndUpdate() }
        $script:grantKey = $currentGrants
    }
    $grants.Visible = $incomingGrants.Count -gt 0
    $grantEmpty.Visible = !$incomingGrants.Count
    $removeGrant.Enabled = $grants.SelectedIndex -ge 0
}

function Set-StartupUnavailable([string]$Message) {
    $script:shareAction = ''
    $script:startupRetry = $true
    $script:pendingWindow = $null
    $script:networkRequired = $false
    $script:resumeAfterNetwork = $false
    Paint-State ([pscustomobject]@{ sharing = $false; captureAvailable = $false })
    $notice.Text = $Message
}

function Request-StartupResume([string]$SelectedLanAddress) {
    if ($script:quitting -or $script:shareAction) { return }
    if ($script:hostProcess -and !$script:hostProcess.HasExited -and $script:hostState.sharing) { return }
    $script:shareAction = 'resume'
    $script:startupRetry = $false
    $script:pendingWindow = $null
    $script:networkRequired = $false
    $script:resumeAfterNetwork = $false
    $notice.Text = ''
    Paint-State $script:hostState
    if (!$script:hostProcess -or $script:hostProcess.HasExited) {
        try {
            if ($script:hostProcess) { $script:hostProcess.Dispose() }
            $script:hostProcess = [Diagnostics.Process]::Start($startInfo)
            $script:readTask = $script:hostProcess.StandardOutput.ReadLineAsync()
        } catch {
            $script:hostProcess = $null
            $script:readTask = $null
            Set-StartupUnavailable '未能启动本机服务。点「重试启动」，或检查运行包是否完整。'
            return
        }
    }
    $request = @{ type = 'resume'; panelPid = $PID }
    if ($SelectedLanAddress) { $request.address = $SelectedLanAddress }
    Send-HostCommand $request
}

function Request-StartShare($Window) {
    if (!$Window -or $script:shareAction -or $script:hostState.sharing -or $script:networkRequired -or !$script:hostState.captureAvailable) { return }
    if ((Find-WindowIndex $Window.id $Window.pid) -lt 0) {
        $notice.Text = '这个窗口已不在列表中。请刷新后再选。'
        return
    }
    $request = @{
        type = 'start'; windowId = $Window.id; pid = $Window.pid; panelPid = $PID
        allowWindowSwitch = $allowWindowSwitch.Checked
    }
    if ($script:networkAddress) { $request.address = $script:networkAddress }
    $script:shareAction = 'start'
    $script:pendingWindow = $Window
    $script:startupRetry = $false
    $notice.Text = ''
    Paint-State $script:hostState
    Send-HostCommand $request
}

function Read-HostMessage($message) {
    switch ($message.type) {
        'notice' {
            $script:shareAction = ''
            $script:pairCodeBusy = $false
            $script:pendingWindow = $null
            $script:resumeAfterNetwork = $false
            if ($script:hostState) { Paint-State $script:hostState }
            $notice.Text = $message.message
            return
        }
        'startup' {
            switch ($message.state) {
                'restoring' {
                    if (!$script:shareAction -and !$script:hostState.sharing) { $script:shareAction = 'resume' }
                }
                'sharing' {
                    $script:networkRequired = $false
                    $script:resumeAfterNetwork = $false
                    $script:pendingWindow = $null
                    $script:startupRetry = $false
                    if ($script:hostState.sharing) { $script:shareAction = '' }
                }
                { $_ -in @('select', 'error') } {
                    $script:networkRequired = [bool]$message.needsNetwork
                    $script:resumeAfterNetwork = $script:networkRequired -and $script:shareAction -eq 'resume'
                    $script:shareAction = ''
                    if (!$script:networkRequired) { $script:pendingWindow = $null }
                    $script:startupRetry = $message.state -eq 'error' -and !$script:networkRequired
                }
            }
            Paint-State $script:hostState
            if ($message.message) { $notice.Text = [string]$message.message }
            return
        }
        'state' { Paint-State $message; return }
        'interfaces' {
            $script:interfaces = @($message.interfaces | Where-Object { $_ })
            $script:networkKnown = $true
            $labels = @($script:interfaces | ForEach-Object { $_.name + '  ' + $_.address })
            $addresses = @($script:interfaces | ForEach-Object address)
            $index = [array]::IndexOf($addresses, $script:networkAddress)
            if ($index -lt 0) { $script:networkAddress = '' }
            $automatic = '自动选择'
            if ($message.defaultAddress -and $addresses -contains $message.defaultAddress) {
                $automatic += '  ' + $message.defaultAddress
                if ($script:networkRequired -and !$script:resumeAfterNetwork) {
                    $script:networkRequired = $false
                    $script:pendingWindow = $null
                    $notice.Text = '已找到可用的局域网，请点选要共享的窗口。'
                }
            }
            Set-Choice $interfaceChoice (@($automatic) + $labels) ($index + 1)
        }
        'choices' {
            $ownPid = $PID
            $script:windows = @($message.windows | Where-Object { $_ -and $_.pid -ne $ownPid })
            $labels = @($script:windows | ForEach-Object { $_.title })
            $windowChoice.BeginUpdate()
            try {
                $windowChoice.Items.Clear()
                foreach ($window in $script:windows) {
                    $item = [Windows.Forms.ListViewItem]::new([string]$window.title)
                    $item.ToolTipText = [string]$window.title
                    $item.Tag = $window
                    [void]$windowChoice.Items.Add($item)
                }
            } finally { $windowChoice.EndUpdate() }
            Set-Choice $source (@('跟随共享窗口') + $labels) $source.SelectedIndex
            $script:audioDevices = @($message.devices)
            $ids = @($script:audioDevices | ForEach-Object id)
            Set-Choice $speaker @($script:audioDevices | ForEach-Object name) ([array]::IndexOf($ids, $message.selectedAudioDeviceId))
        }
    }
    if ($script:hostState) { Paint-State $script:hostState }
}

$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 100
$timer.Add_Tick({
    try {
        for ($line = 0; $line -lt 25 -and $script:readTask -and $script:readTask.IsCompleted; $line++) {
            $value = $script:readTask.GetAwaiter().GetResult()
            if ($null -eq $value) {
                $script:readTask = $null
                Set-StartupUnavailable '本机服务已停止。点「重试启动」可重新连接。'
                break
            }
            $script:readTask = $script:hostProcess.StandardOutput.ReadLineAsync()
            Read-HostMessage (ConvertFrom-Json $value)
        }
        if ($activation.WaitOne(0)) {
            Show-Panel
            Request-StartupResume
        }
    } catch { $notice.Text = $_.Exception.Message }
})

$refresh.Add_Click({ Send-HostCommand @{ type = 'list' } })
$refreshNetwork.Add_Click({ Send-HostCommand @{ type = 'list' } })
$chooseNetwork.Add_LinkClicked({ $tabs.SelectedTab = $settingsPage; [void]$interfaceChoice.Focus() })
$phoneTrust.Add_LinkClicked({ $tabs.SelectedTab = $settingsPage; [void]$certificate.Focus() })
$windowChoice.Add_MouseDown({
    param($sender, $eventArgs)
    $script:pressedChoice = if ($eventArgs.Button -eq 'Left') { $sender.GetItemAt($eventArgs.X, $eventArgs.Y) }
})
$windowChoice.Add_MouseUp({
    param($sender, $eventArgs)
    $pressed = $script:pressedChoice
    $script:pressedChoice = $null
    if ($pressed -and $eventArgs.Button -eq 'Left' -and [object]::ReferenceEquals($pressed, $sender.GetItemAt($eventArgs.X, $eventArgs.Y))) {
        Request-StartShare $pressed.Tag
    }
})
$windowChoice.Add_KeyDown({
    param($sender, $eventArgs)
    if ($eventArgs.KeyCode -eq 'Enter' -and $sender.SelectedItems.Count -eq 1) {
        $eventArgs.SuppressKeyPress = $true
        Request-StartShare $sender.SelectedItems[0].Tag
    }
})
$interfaceChoice.Add_SelectionChangeCommitted({
    if ($script:shareAction -or $script:hostState.sharing) { return }
    $index = $interfaceChoice.SelectedIndex - 1
    $script:networkAddress = if ($index -ge 0) { $script:interfaces[$index].address } else { '' }
    if ($script:networkAddress -and $script:networkRequired) {
        $script:networkRequired = $false
        $resume = $script:resumeAfterNetwork
        $script:resumeAfterNetwork = $false
        if ($script:pendingWindow) {
            $window = $script:pendingWindow
            $script:pendingWindow = $null
            $tabs.SelectedTab = $sharePage
            Request-StartShare $window
        } elseif ($resume) {
            $tabs.SelectedTab = $sharePage
            Request-StartupResume -SelectedLanAddress $script:networkAddress
        }
    }
    if ($script:hostState) { Paint-State $script:hostState }
})

function Request-EndShare {
    if (!$script:hostState.sharing -or $script:shareAction) { return }
    $script:shareAction = 'stop'
    $notice.Text = ''
    Paint-State $script:hostState
    Send-HostCommand @{ type = 'stop' }
}

$toggleShare.Add_Click({ Request-EndShare })
$retryStartup.Add_Click({ Request-StartupResume })
$copy.Add_Click({
    if (!$address.Text) { return }
    try {
        [Windows.Forms.Clipboard]::SetText($address.Text)
        $notice.Text = '已复制连接地址。'
    } catch {
        $notice.Text = '剪贴板正被占用，请再试一次。'
    }
})
$certificate.Add_Click({
    $cert = $script:hostState.trustRootPath
    if ($cert -and (Test-Path -LiteralPath $cert)) {
        [void][Diagnostics.Process]::Start('explorer.exe', ('/select,"' + $cert + '"'))
    }
})
$newCode.Add_Click({
    if (!$script:hostState.sharing -or $script:pairCodeBusy) { return }
    $script:pairCodeBusy = $true
    Paint-State $script:hostState
    Send-HostCommand @{ type = 'new-code' }
})
$approve.Add_Click({ Send-HostCommand @{ type = 'approve' } })
$deny.Add_Click({ Send-HostCommand @{ type = 'deny' } })

$addFile.Add_Click({
    $dialog = [Windows.Forms.OpenFileDialog]::new()
    $dialog.Title = '选择允许远端读取的视频文件'
    $dialog.Filter = '视频文件|*.mp4;*.m4v;*.mov;*.webm;*.mkv;*.avi;*.wmv;*.mxf;*.mpg;*.mpeg'
    $dialog.RestoreDirectory = $true
    if ($dialog.ShowDialog($form) -eq 'OK') { Send-HostCommand @{ type = 'add-grant'; kind = 'file'; path = $dialog.FileName } }
    $dialog.Dispose()
})
$addFolder.Add_Click({
    $dialog = [Windows.Forms.FolderBrowserDialog]::new()
    $dialog.Description = '选择允许远端读取视频的导出目录'
    $dialog.ShowNewFolderButton = $false
    if ($dialog.ShowDialog($form) -eq 'OK') { Send-HostCommand @{ type = 'add-grant'; kind = 'directory'; path = $dialog.SelectedPath } }
    $dialog.Dispose()
})
$grants.Add_SelectedIndexChanged({ $removeGrant.Enabled = $grants.SelectedIndex -ge 0 })
$devices.Add_SelectedIndexChanged({
    $items = @($script:hostState.devices | Where-Object { $_ })
    $selectedDevice = if ($devices.SelectedIndex -ge 0 -and $devices.SelectedIndex -lt $items.Count) { $items[$devices.SelectedIndex] } else { $null }
    $revoke.Enabled = $null -ne $selectedDevice
    $transferControl.Enabled = [bool]$script:hostState.sharing -and ($null -ne $selectedDevice) -and [bool]$selectedDevice.online -and ![bool]$selectedDevice.isOwner
})
$transferControl.Add_Click({
    $items = @($script:hostState.devices | Where-Object { $_ })
    if ($devices.SelectedIndex -ge 0 -and $devices.SelectedIndex -lt $items.Count) {
        Send-HostCommand @{ type = 'transfer-control'; id = $items[$devices.SelectedIndex].id }
    }
})
$controlPolicyChoice.Add_SelectionChangeCommitted({
    $policy = if ($controlPolicyChoice.SelectedIndex -eq 1) { 'approve' } else { 'direct' }
    Send-HostCommand @{ type = 'control-policy'; policy = $policy }
})
$removeGrant.Add_Click({
    if ($grants.SelectedIndex -ge 0) { Send-HostCommand @{ type = 'revoke-grant'; id = $script:hostState.grants[$grants.SelectedIndex].id } }
})
$revoke.Add_Click({
    if ($devices.SelectedIndex -ge 0) { Send-HostCommand @{ type = 'revoke-device'; id = $script:hostState.devices[$devices.SelectedIndex].id } }
})
$speaker.Add_SelectionChangeCommitted({
    if ($speaker.SelectedIndex -ge 0) { Send-HostCommand @{ type = 'audio-device'; id = $script:audioDevices[$speaker.SelectedIndex].id } }
})
$source.Add_SelectionChangeCommitted({
    if ($source.SelectedIndex -eq 0) { Send-HostCommand @{ type = 'audio-source'; pid = $null } }
    elseif ($source.SelectedIndex -gt 0) {
        $window = $script:windows[$source.SelectedIndex - 1]
        Send-HostCommand @{ type = 'audio-source'; pid = $window.pid; windowId = $window.id }
    }
})
$recover.Add_Click({ Send-HostCommand @{ type = 'recover-audio' } })

$tray.Add_DoubleClick({ Show-Panel })
$openItem.Add_Click({ Show-Panel })
$stopItem.Add_Click({ Request-EndShare })
$exitItem.Add_Click({ $script:quitting = $true; $form.Close() })
$form.Add_Shown({ Request-StartupResume })
$form.Add_Resize({ if ($form.WindowState -eq 'Minimized') { $form.Hide() } })
$form.Add_FormClosing({
    param($sender, $eventArgs)
    if (!$script:quitting -and $eventArgs.CloseReason -eq 'UserClosing') {
        $eventArgs.Cancel = $true
        $form.Hide()
    }
})

try {
    $timer.Start()
    [Windows.Forms.Application]::Run($form)
} finally {
    $timer.Stop()
    $script:quitting = $true
    if ($script:hostProcess) {
        Send-HostCommand @{ type = 'shutdown' }
        $script:hostProcess.StandardInput.Dispose()
        if (!$script:hostProcess.WaitForExit(3500)) { $script:hostProcess.Kill() }
        $script:hostProcess.Dispose()
    }
    if ($qrImage.Image) { $qrImage.Image.Dispose() }
    $tray.Dispose()
    $timer.Dispose()
    $tips.Dispose()
    $activation.Dispose()
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
