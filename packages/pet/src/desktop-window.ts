import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { createInterface } from 'node:readline'
import type { PsychePersonaPresence } from 'dsh-psyche-contract'
import { speechLevels } from './speech-levels.js'

export type PetConnection = 'connected' | 'write-frozen' | 'offline'
export type PetCharacter = 'sprout' | 'cloud'
export type PetDesktopCommand = { action: 'send'; text: string; draftGrant?: string } |
  { action: 'stop' | 'reset' | 'speak' | 'stop-voice' | 'record' | 'cancel-recording' | 'hide-preview' | 'sticker' | 'hide-sticker' | 'sticker-render-failed' }
export interface PetDialogueView {
  mode: 'unavailable' | 'ready' | 'running' | 'busy'
  history: readonly { input: string; text: string }[]
  note: '' | 'cancelled' | 'failed'
  playback?: 'ready' | 'speaking' | 'failed'
  recording?: 'ready' | 'opening' | 'recording' | 'transcribing' | 'failed' | 'empty'
  presence?: { mood: PsychePersonaPresence['mood'];
    activity: PsychePersonaPresence['activity'] | 'responding' | 'completed' | 'failed' | 'cancelled' }
  preview?: { id: string; text: string }
  sticker?: 'ready' | 'loading' | 'empty' | 'failed'
}

const DESKTOP_BOOTSTRAP = String.raw`
$ErrorActionPreference = 'Stop'
$script:inputReader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false))
$payload = $script:inputReader.ReadLine()
if ($payload) { & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)))) }
`

const DESKTOP_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName PresentationFramework
$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
    Title="Psyche" Width="260" Height="96" WindowStyle="None" AllowsTransparency="True" Background="Transparent"
    ResizeMode="NoResize" ShowInTaskbar="False" ShowActivated="False" Topmost="True">
  <Border CornerRadius="24" BorderBrush="#3F7191" BorderThickness="1" Background="#E813283D" Padding="14">
    <Grid>
      <Grid.ColumnDefinitions><ColumnDefinition Width="61"/><ColumnDefinition Width="*"/><ColumnDefinition Width="Auto"/></Grid.ColumnDefinitions>
      <Grid x:Name="HomeScene" Width="59" Height="66" HorizontalAlignment="Left" Margin="-4,0,0,0"
          Visibility="Collapsed" IsHitTestVisible="False">
        <Border CornerRadius="26,26,5,5" Margin="2,0,2,5" BorderThickness="2" BorderBrush="#DCA982">
          <Border.Background>
            <LinearGradientBrush StartPoint="0,0" EndPoint="0,1">
              <GradientStop Color="#315481" Offset="0"/>
              <GradientStop Color="#DC91A0" Offset="0.75"/>
              <GradientStop Color="#FFCA8B" Offset="1"/>
            </LinearGradientBrush>
          </Border.Background>
        </Border>
        <Path Fill="#FFEDBE" Data="M 41,7 C 34,15 42,21 48,17 C 43,26 29,15 41,7 Z"/>
        <Path Stroke="#FFD9AC" StrokeThickness="1.2" Data="M 11,18 h 5 M 13.5,15.5 v 5 M 47,29 h 4 M 49,27 v 4"/>
        <Path Fill="#465A79" Data="M 4,47 L 13,38 L 25,48 L 43,31 L 55,43 L 55,59 L 4,59 Z"/>
        <Border Background="#CE926F" Height="6" CornerRadius="3" VerticalAlignment="Bottom" Margin="0,0,0,2"/>
        <Ellipse Width="37" Height="5" Fill="#73393450" VerticalAlignment="Bottom" Margin="0,0,0,6"/>
      </Grid>
      <Grid x:Name="Character" VerticalAlignment="Center" HorizontalAlignment="Left" Width="51" Height="53">
        <Ellipse x:Name="Mood" Margin="1,1,2,3" StrokeThickness="1.5" Visibility="Collapsed" />
        <Path x:Name="Body" Stretch="Uniform" Width="37" Height="43" VerticalAlignment="Center" />
        <Ellipse x:Name="LeftEye" Width="4" Height="5" Margin="16,26,0,0" HorizontalAlignment="Left" VerticalAlignment="Top" RenderTransformOrigin="0.5,0.5" />
        <Ellipse x:Name="RightEye" Width="4" Height="5" Margin="0,26,16,0" HorizontalAlignment="Right" VerticalAlignment="Top" RenderTransformOrigin="0.5,0.5" />
        <Ellipse x:Name="Mouth" Width="7" Height="2" Margin="0,0,0,14" HorizontalAlignment="Center" VerticalAlignment="Bottom" />
        <Ellipse x:Name="LeftCheek" Width="5" Height="3" Margin="12,33,0,0" HorizontalAlignment="Left" VerticalAlignment="Top" />
        <Ellipse x:Name="RightCheek" Width="5" Height="3" Margin="0,33,12,0" HorizontalAlignment="Right" VerticalAlignment="Top" />
        <Ellipse x:Name="Presence" Width="8" Height="8" Margin="0,0,2,4" Fill="#FFA1ABC5" Stroke="#19364B" StrokeThickness="1.5" HorizontalAlignment="Right" VerticalAlignment="Bottom" />
      </Grid>
      <StackPanel Grid.Column="1" VerticalAlignment="Center">
        <TextBlock x:Name="PetName" FontSize="15" FontWeight="SemiBold" Foreground="#EDF6FF"/>
        <TextBlock x:Name="Connection" FontSize="11" Foreground="#ABC5DF" Margin="0,3,0,0"/>
        <TextBlock x:Name="Activity" FontSize="11" Foreground="#E0CEFF" Margin="0,3,0,0" Visibility="Collapsed"/>
      </StackPanel>
      <Button Grid.Column="2" x:Name="ChatButton" VerticalAlignment="Center" Padding="9,5" IsEnabled="False" />
      <Popup x:Name="ReplyPreview" Placement="Top" AllowsTransparency="True" IsHitTestVisible="False" VerticalOffset="-6">
        <Border Padding="13,9" CornerRadius="12" Background="#F02A4160" BorderBrush="#5484A7" BorderThickness="1">
          <TextBlock x:Name="ReplyPreviewText" MaxWidth="230" Foreground="#F4FAFF" FontSize="13" TextWrapping="Wrap" />
        </Border>
      </Popup>
    </Grid>
  </Border>
</Window>
'@
$chatXaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
    Width="430" Height="470" MinWidth="330" MinHeight="350" ShowInTaskbar="False" WindowStartupLocation="CenterScreen"
    Background="#13283D" Foreground="#EDF6FF">
  <Grid Margin="16">
    <Grid.RowDefinitions><RowDefinition Height="*"/><RowDefinition Height="Auto"/><RowDefinition Height="Auto"/><RowDefinition Height="Auto"/></Grid.RowDefinitions>
    <ScrollViewer x:Name="TranscriptScroll" VerticalScrollBarVisibility="Auto" Focusable="True" Background="#192F46" Padding="12">
      <StackPanel>
        <StackPanel x:Name="Transcript" />
        <Border x:Name="StickerCard" Visibility="Collapsed" Background="#243B53" CornerRadius="10" Padding="8" Margin="0,8,0,0">
          <StackPanel>
            <Image x:Name="StickerImage" MaxHeight="124" MaxWidth="180" Stretch="Uniform" HorizontalAlignment="Left" />
            <DockPanel Margin="0,5,0,0">
              <Button x:Name="StickerClose" DockPanel.Dock="Right" Padding="7,3" Content="关闭表情"/>
              <TextBlock x:Name="StickerCaption" Foreground="#E8F2FC" Margin="0,0,8,0" TextWrapping="Wrap" VerticalAlignment="Center"/>
            </DockPanel>
          </StackPanel>
        </Border>
      </StackPanel>
    </ScrollViewer>
    <TextBlock x:Name="ChatStatus" Grid.Row="1" Margin="0,9,0,8" TextWrapping="Wrap" />
    <TextBox x:Name="ChatMessage" Grid.Row="2" MinHeight="54" MaxLength="1200" AcceptsReturn="True" TextWrapping="Wrap"
      VerticalScrollBarVisibility="Auto" Padding="8" />
    <WrapPanel Grid.Row="3" Margin="0,10,0,0" HorizontalAlignment="Right">
      <Button x:Name="ChatSticker" Margin="0,0,8,4" Padding="10,5" Content="表情" Visibility="Collapsed"/>
      <Button x:Name="ChatRecord" Margin="0,0,8,0" Padding="10,5" Visibility="Collapsed" />
      <Button x:Name="ChatSpeak" Margin="0,0,8,0" Padding="10,5" Visibility="Collapsed" />
      <Button x:Name="ChatReset" Margin="0,0,8,0" Padding="10,5" />
      <Button x:Name="ChatStop" Margin="0,0,8,0" Padding="10,5" />
      <Button x:Name="ChatSend" Padding="13,5" />
    </WrapPanel>
  </Grid>
</Window>
'@
$app = [System.Windows.Application]::new()
$app.ShutdownMode = [System.Windows.ShutdownMode]::OnExplicitShutdown
$window = [System.Windows.Markup.XamlReader]::Parse($xaml)
$app.MainWindow = $window
# WinForms and WPF share this process' DPI awareness. Work areas and persisted
# points use device pixels. Convert both corners, including negative origins.
$null = [System.Windows.Interop.WindowInteropHelper]::new($window).EnsureHandle()
try { Add-Type -AssemblyName System.Windows.Forms } catch {}
function Get-PetScale {
  if ($probe -and $script:virtualScreens) { return 1.5 }
  $target = [System.Windows.PresentationSource]::FromVisual($window).CompositionTarget
  if ($null -ne $target -and $target.TransformToDevice.M11 -gt 0) { return $target.TransformToDevice.M11 }
  return 1.0
}
function Get-PetAreas {
  if ($probe -and $script:virtualScreens) {
    [Windows.Rect]::new(0, 0, 960, 720)
    if ($script:virtualScreens -eq 2) { [Windows.Rect]::new(-960, -180, 960, 720) }
    return
  }
  try {
    $scale = Get-PetScale
    $screens = [System.Windows.Forms.Screen]::AllScreens | Sort-Object Primary -Descending
    if ($screens) {
      foreach ($screen in $screens) {
        $r = $screen.WorkingArea
        [Windows.Rect]::new($r.X / $scale, $r.Y / $scale, $r.Width / $scale, $r.Height / $scale)
      }
      return
    }
  } catch {}
  [System.Windows.SystemParameters]::WorkArea
}
function Get-PetArea {
  $areas = @(Get-PetAreas)
  $best = $areas[0]
  $largest = 0
  $bounds = [Windows.Rect]::new($window.Left, $window.Top, $window.Width, $window.Height)
  foreach ($area in $areas) {
    $visible = [Windows.Rect]::Intersect($bounds, $area)
    if (-not $visible.IsEmpty -and $visible.Width * $visible.Height -gt $largest) {
      $best = $area
      $largest = $visible.Width * $visible.Height
    }
  }
  return $best
}
function Place-Pet([bool]$reset, [bool]$save) {
  if ($reset) {
    $area = @(Get-PetAreas)[0]
  } else {
    $area = Get-PetArea
    $reset = $window.Left -ge $area.Right -or $window.Left + $window.Width -le $area.Left -or
      $window.Top -ge $area.Bottom -or $window.Top + $window.Height -le $area.Top
  }
  $x = if ($reset) { $area.Right - $window.Width - 24 } else { $window.Left }
  $y = if ($reset) { $area.Bottom - $window.Height - 24 } else { $window.Top }
  $x = [Math]::Max($area.Left, [Math]::Min($x, $area.Right - $window.Width))
  $y = [Math]::Max($area.Top, [Math]::Min($y, $area.Bottom - $window.Height))
  if ($window.Left -ne $x) { $window.Left = $x }
  if ($window.Top -ne $y) { $window.Top = $y }
  if ($save -or $probe) {
    $scale = Get-PetScale
    $point = ([int]($x * $scale)).ToString() + ',' + ([int]($y * $scale)).ToString()
    if ($save) { [Console]::WriteLine('save-position:' + $point) }
    if ($probe) { [Console]::WriteLine('position:' + $point) }
  }
}
if ($null -ne $savedX) {
  $scale = Get-PetScale
  $window.Left = $savedX / $scale
  $window.Top = $savedY / $scale
}
Place-Pet ($null -eq $savedX) $false
$script:nextBounds = [DateTime]::UtcNow.AddSeconds(3)
$script:dragging = $false
$window.FindName('PetName').Text = '心灵'
$script:caption = $window.FindName('Connection')
$script:presence = $window.FindName('Presence')
$mood = $window.FindName('Mood')
$activity = $window.FindName('Activity')
$script:mouth = $window.FindName('Mouth')
$character = $window.FindName('Character')
$replyPreview = $window.FindName('ReplyPreview')
$replyPreview.PlacementTarget = $character
$replyPreviewText = $window.FindName('ReplyPreviewText')
$body = $window.FindName('Body')
$eyes = @($window.FindName('LeftEye'), $window.FindName('RightEye'))
$cheeks = @($window.FindName('LeftCheek'), $window.FindName('RightCheek'))
foreach ($eye in $eyes) { $eye.RenderTransform = [System.Windows.Media.ScaleTransform]::new() }
$silhouettes = @{
  sprout = 'M 20,46 C 7,46 1,37 3,28 C 5,20 11,17 19,17 C 11,13 8,8 8,3 C 16,3 21,7 23,14 C 25,5 31,2 39,1 C 37,10 32,15 26,18 C 37,19 43,26 42,34 C 41,42 33,46 20,46 Z'
  cat = 'M 20,44 C 8,44 2,37 2,29 C 2,24 5,21 6,18 L 5,5 Q 5,1 9,4 L 17,12 Q 22,11 27,12 L 35,4 Q 39,1 39,6 L 38,18 C 41,22 43,25 43,30 C 43,38 35,44 20,44 Z'
  rabbit = 'M 20,46 C 8,46 2,41 2,32 C 2,26 6,21 12,20 C 8,14 7,2 12,1 C 17,0 20,11 20,18 L 23,18 C 24,10 27,0 32,1 C 37,3 35,14 31,20 C 39,23 43,27 43,33 C 43,42 33,46 20,46 Z'
}
$builtIn = @{
  sprout = @{ format='psyche-pet/v1'; name='小芽'; shape='sprout'; body='#71CBB1'; accent='#FFD2B1'; face='#164738' }
  cloud = @{ format='psyche-pet/v1'; name='云猫'; shape='cat'; body='#A9C5F4'; accent='#FFCBDE'; face='#233C65' }
}
function Show-Character($pack) {
  if ($pack -is [Collections.IDictionary]) {
    $names = @($pack.Keys)
  } else {
    $names = @($pack.PSObject.Properties.Name)
  }
  if ($names.Count -ne 6 -or $pack.format -cne 'psyche-pet/v1' -or
      $pack.name -isnot [string] -or [string]::IsNullOrWhiteSpace($pack.name) -or
      $pack.name -notmatch '\A[\p{L}\p{M}\p{N} _-]{1,24}\z' -or
      $pack.shape -isnot [string] -or $pack.shape -cnotin 'sprout','cat','rabbit') {
    throw 'PET_CHARACTER_FORMAT'
  }
  foreach ($color in $pack.body, $pack.accent, $pack.face) {
    if ($color -isnot [string] -or $color -notmatch '\A#[0-9A-Fa-f]{6}\z') { throw 'PET_CHARACTER_COLOR' }
  }
  $converter = [System.Windows.Media.BrushConverter]::new()
  $body.Data = [System.Windows.Media.Geometry]::Parse($silhouettes[$pack.shape])
  $body.Fill = $converter.ConvertFromString($pack.body)
  $script:mouth.Fill = $converter.ConvertFromString($pack.face)
  foreach ($eye in $eyes) { $eye.Fill = $script:mouth.Fill }
  foreach ($cheek in $cheeks) { $cheek.Fill = $converter.ConvertFromString($pack.accent) }
  $character.ToolTip = $pack.name
  [System.Windows.Automation.AutomationProperties]::SetName($character, $pack.name)
  if ($probe) { [Console]::WriteLine('character:' + $character.ToolTip + '|' + $pack.shape) }
}
function Read-Character([string] $source) {
  if ($source.Length -gt 2048) { throw 'PET_CHARACTER_SIZE' }
  Show-Character (ConvertFrom-Json -InputObject $source)
}
$chatButton = $window.FindName('ChatButton')
$chatButton.Content = '对话'
$chat = [System.Windows.Markup.XamlReader]::Parse($chatXaml)
$chat.Title = '心灵对话'
$chatInput = $chat.FindName('ChatMessage')
$chatScroll = $chat.FindName('TranscriptScroll')
$chatText = $chat.FindName('Transcript')
$chatStatus = $chat.FindName('ChatStatus')
$chatSend = $chat.FindName('ChatSend')
$chatStop = $chat.FindName('ChatStop')
$chatSticker = $chat.FindName('ChatSticker')
$stickerCard = $chat.FindName('StickerCard')
$stickerImage = $chat.FindName('StickerImage')
$stickerCaption = $chat.FindName('StickerCaption')
$chatReset = $chat.FindName('ChatReset')
$chatSpeak = $chat.FindName('ChatSpeak')
$chatRecord = $chat.FindName('ChatRecord')
$chatSpeak.Content = '朗读'
$chatSpeak.ToolTip = '朗读最近完成的回复，最多 320 字'
$chatRecord.ToolTip = '点击或按 Ctrl+Shift+R 开始或完成录音'
$chatSend.Content = '发送'
$chatStop.Content = '停止'
$chatReset.Content = '清空对话'
[System.Windows.Automation.AutomationProperties]::SetName($chatInput, '消息')
$script:quitting = $false
$script:audio = $null
$script:audioStream = $null
$script:audioClock = [Diagnostics.Stopwatch]::new()
$script:levels = [byte[]]::new(0)
$script:mouthLevel = 0
$script:previewKey = ''
$script:previewUntil = [DateTime]::MinValue
$script:transcriptKey = ''
$messageBrush = [System.Windows.Media.BrushConverter]::new()
$bubbleForeground = $messageBrush.ConvertFromString('#F4FAFF')
$personBubble = $messageBrush.ConvertFromString('#315680')
$personaBubble = $messageBrush.ConvertFromString('#263D58')
function Add-Bubble([string] $text, [bool] $isUser) {
  $block = [System.Windows.Controls.TextBlock]::new()
  $block.Text = $text
  $block.TextWrapping = 'Wrap'
  $block.FontSize = 14
  $block.Foreground = $bubbleForeground
  $bubble = [System.Windows.Controls.Border]::new()
  $bubble.Child = $block
  $bubble.Background = if ($isUser) { $personBubble } else { $personaBubble }
  $bubble.HorizontalAlignment = if ($isUser) { 'Right' } else { 'Left' }
  $bubble.Margin = if ($isUser) { [System.Windows.Thickness]::new(25,0,1,7) } else { [System.Windows.Thickness]::new(1,0,25,11) }
  $bubble.Padding = [System.Windows.Thickness]::new(11,7,11,7)
  $bubble.CornerRadius = [System.Windows.CornerRadius]::new(11)
  $role = if ($isUser) { '你' } else { '心灵' }
  [System.Windows.Automation.AutomationProperties]::SetName($block, $role + '：' + $text)
  [void]$chatText.Children.Add($bubble)
}
function Close-Preview {
  if ($probe -and $replyPreviewText.Text.Length -gt 0) { [Console]::WriteLine('preview:closed') }
  $replyPreview.IsOpen = $false
  $replyPreviewText.Text = ''
}
function Close-Sticker {
  if ($probe -and $stickerImage.Source) { [Console]::WriteLine('sticker:hidden') }
  $stickerImage.Source = $null
  $stickerCaption.Text = ''
  $stickerCard.Visibility = 'Collapsed'
}
function Show-Mouth([int] $level) {
  if ($script:mouthLevel -eq $level) { return }
  $script:mouthLevel = $level
  $script:mouth.Height = 2 + [Math]::Min(100, $level) * 0.09
  if ($probe) { [Console]::WriteLine('mouth:' + $level) }
}
function Stop-Audio {
  $script:audioClock.Reset()
  $script:levels = [byte[]]::new(0)
  Show-Mouth 0
  if ($null -ne $script:audio) { $script:audio.Stop(); $script:audio.Dispose(); $script:audio = $null }
  if ($null -ne $script:audioStream) { $script:audioStream.Dispose(); $script:audioStream = $null }
}
$chat.Add_Closing({ param($sender, $eventArgs)
  if (-not $script:quitting) { $eventArgs.Cancel = $true; $chat.Hide() }
})
$chat.Add_KeyDown({ param($sender, $eventArgs) if ($eventArgs.Key -eq 'Escape') { $chat.Hide() } })
$recordShortcut = [int][System.Windows.Input.ModifierKeys]::Control -bor [int][System.Windows.Input.ModifierKeys]::Shift
$chat.Add_PreviewKeyDown({ param($sender, $eventArgs)
  if ($eventArgs.Key -eq 'R' -and [int][System.Windows.Input.Keyboard]::Modifiers -eq $recordShortcut -and $chatRecord.IsEnabled -and $chatRecord.IsVisible) {
    $eventArgs.Handled = $true
    if (-not $eventArgs.IsRepeat) { [Console]::WriteLine('command:{"action":"record"}') }
  }
})
$chatButton.Add_Click({
  Stop-Roaming
  if ($null -eq $chat.Owner) { $chat.Owner = $window }
  $chat.Show(); [void]$chat.Activate(); [void]$chatInput.Focus()
})
# WPF edits use UTF-16 offsets. Keep provenance only, without a second copy of the text.
$script:voiceMask = ''
$script:draftGrant = ''
$chatInput.Add_TextChanged({ param($sender, $eventArgs)
  if (-not $script:draftGrant) { return }
  foreach ($change in $eventArgs.Changes) {
    $script:voiceMask = $script:voiceMask.Remove($change.Offset, $change.RemovedLength).Insert($change.Offset, ('0' * $change.AddedLength))
  }
})
function Clear-VoiceDraft {
  if (-not $script:draftGrant) { return }
  $script:draftGrant = ''
  $manual = [Text.StringBuilder]::new()
  $original = $chatInput.Text
  $caret = 0
  for ($i = 0; $i -lt $original.Length; $i++) {
    if ($script:voiceMask[$i] -eq '0') {
      [void]$manual.Append($original[$i])
      if ($i -lt $chatInput.CaretIndex) { $caret++ }
    }
  }
  $script:voiceMask = ''
  $chatInput.Text = $manual.ToString()
  $chatInput.CaretIndex = $caret
  $chatInput.IsUndoEnabled = $true
}
function Reset-ChatInput {
  $chatInput.Clear()
  Clear-VoiceDraft
  $chatInput.IsUndoEnabled = $false
  $chatInput.IsUndoEnabled = $true
}
$chatSend.Add_Click({
  $text = $chatInput.Text.Trim()
  if ($text.Length -eq 0) { return }
  $message = @{ action = 'send'; text = $text }
  if ($script:draftGrant -and $script:voiceMask.Contains('1')) { $message.draftGrant = $script:draftGrant }
  [Console]::WriteLine('command:' + (ConvertTo-Json -Compress -InputObject $message))
  Reset-ChatInput
  $chatSend.IsEnabled = $false
})
$chatStop.Add_Click({ [Console]::WriteLine('command:{"action":"stop"}') })
$chatSticker.Add_Click({ [Console]::WriteLine('command:{"action":"sticker"}') })
$chat.FindName('StickerClose').Add_Click({
  Close-Sticker
  [Console]::WriteLine('command:{"action":"hide-sticker"}')
})
$chatSpeak.Add_Click({ [Console]::WriteLine('command:{"action":"speak"}') })
$chatRecord.Add_Click({ [Console]::WriteLine('command:{"action":"record"}') })
$chat.Add_IsVisibleChanged({
  if (-not $chat.IsVisible) {
    Close-Preview
    Close-Sticker
    Stop-Audio
    [Console]::WriteLine('command:{"action":"hide-preview"}')
    [Console]::WriteLine('command:{"action":"hide-sticker"}')
    [Console]::WriteLine('command:{"action":"stop-voice"}')
  }
})
$chat.Add_Deactivated({
  [Console]::WriteLine('command:{"action":"cancel-recording"}')
  Close-Preview
  [Console]::WriteLine('command:{"action":"hide-preview"}')
})
$chatReset.Add_Click({ Reset-ChatInput; [Console]::WriteLine('command:{"action":"reset"}') })
$script:pending = $script:inputReader.ReadLineAsync()
$script:last = ''
$script:roaming = $false
$script:dialogueBusy = $false
$script:nextBlink = [DateTime]::UtcNow.AddSeconds(4)
$script:nextMove = [DateTime]::UtcNow.AddSeconds(18)
function Stop-Roaming {
  $left = $window.Left
  $window.BeginAnimation([System.Windows.Window]::LeftProperty, $null)
  $window.Left = $left
}
function Move-Pet {
  if (-not $script:roaming -or $script:last -ne 'connected' -or $script:dialogueBusy -or
      $chat.IsVisible -or $window.IsMouseOver -or $menu.IsOpen -or $script:audioClock.IsRunning) { return }
  if (-not $probe -and (-not $window.IsVisible -or -not [System.Windows.SystemParameters]::ClientAreaAnimation)) { return }
  $area = Get-PetArea
  $maximum = $area.Right - $window.Width
  $from = $window.Left
  if ($from -lt $area.Left -or $from -gt $maximum -or $window.Top -lt $area.Top -or
      $window.Top + $window.Height -gt $area.Bottom) { return }
  $distance = Get-Random -Minimum 16 -Maximum 37
  $direction = if ($from -gt ($area.Left + $maximum) / 2) { -1 } else { 1 }
  $to = [Math]::Max($area.Left, [Math]::Min($maximum, $from + $distance * $direction))
  if ([Math]::Abs($from - $to) -lt 1) { return }
  $animation = [System.Windows.Media.Animation.DoubleAnimation]::new($from, $to, [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(690)))
  $animation.EasingFunction = [System.Windows.Media.Animation.QuadraticEase]::new()
  $animation.FillBehavior = [System.Windows.Media.Animation.FillBehavior]::Stop
  $window.Left = $to
  $window.BeginAnimation([System.Windows.Window]::LeftProperty, $animation)
  if ($probe -and $window.HasAnimatedProperties) {
    $target = $window.GetAnimationBaseValue([System.Windows.Window]::LeftProperty)
    [Console]::WriteLine('motion:' + $target.ToString([Globalization.CultureInfo]::InvariantCulture))
  }
}
$timer = [System.Windows.Threading.DispatcherTimer]::new()
$activeInterval = [TimeSpan]::FromMilliseconds(40)
$idleInterval = [TimeSpan]::FromMilliseconds(160)
$timer.Interval = $activeInterval
$timer.Add_Tick({
  $interval = if ($script:audioClock.IsRunning -or $script:pending.IsCompleted -or $chat.IsVisible) {
    $activeInterval
  } else { $idleInterval }
  if ($timer.Interval -ne $interval) {
    $timer.Interval = $interval
    if ($probe) { [Console]::WriteLine('interval:' + [int]$interval.TotalMilliseconds) }
  }
  if ($script:audioClock.IsRunning) {
    $slot = [int][Math]::Floor($script:audioClock.ElapsedMilliseconds / 40)
    if ($slot -lt $script:levels.Length) { Show-Mouth $script:levels[$slot] } else { Show-Mouth 0 }
    # Release the last buffer even if the stop message was lost.
    $limit = if ($script:levels.Length) { $script:levels.Length * 40 } else { 45000 }
    if ($script:audioClock.ElapsedMilliseconds -ge ($limit + 400)) { Stop-Audio }
  }
  $now = [DateTime]::UtcNow
  if ($replyPreviewText.Text.Length -gt 0 -and $now -ge $script:previewUntil) { Close-Preview }
  if ($now -ge $script:nextBlink) {
    $script:nextBlink = $now.AddSeconds((Get-Random -Minimum 4 -Maximum 10))
    if ($window.IsVisible -and [System.Windows.SystemParameters]::ClientAreaAnimation) {
      $blink = [System.Windows.Media.Animation.DoubleAnimation]::new(1, 0.15, [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(85)))
      $blink.AutoReverse = $true
      $blink.FillBehavior = [System.Windows.Media.Animation.FillBehavior]::Stop
      foreach ($eye in $eyes) { $eye.RenderTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $blink) }
    }
  }
  if ($now -ge $script:nextBounds -and -not $script:dragging -and -not $window.HasAnimatedProperties) {
    $script:nextBounds = $now.AddSeconds(3)
    if (-not $probe) { Place-Pet $false $false }
  }
  if ($now -ge $script:nextMove) {
    $script:nextMove = $now.AddSeconds((Get-Random -Minimum 18 -Maximum 35))
    Move-Pet
  }
  if (-not $script:pending.IsCompleted) { return }
  $line = $script:pending.GetAwaiter().GetResult()
  if ($null -eq $line -or $line -eq 'quit') { $window.Close(); return }
  $script:pending = $script:inputReader.ReadLineAsync()
  if ($line -eq 'character:sprout' -or $line -eq 'character:cloud') { Show-Character $builtIn[$line.Substring(10)]; return }
  if ($probe -and $line -match '^probe-drag:(-?[0-9]{1,6}),(-?[0-9]{1,6})$') {
    Stop-Roaming
    $scale = Get-PetScale
    $window.Left = [int]$Matches[1] / $scale
    $window.Top = [int]$Matches[2] / $scale
    Place-Pet $false $true
    return
  }
  if ($probe -and $line -eq 'probe-unplug') { $script:virtualScreens = 1; Place-Pet $false $false; return }
  if ($probe -and $line -eq 'probe-home') { Place-Pet $true $true; return }
  if ($line -eq 'position-unsaved') { $homeItem.Header = '位置未保存 · 重置到主屏'; return }
  if ($line -eq 'position-saved') { $homeItem.Header = '重置到主屏'; return }
  if ($line -in 'home-scene:on','home-scene:off') {
    $scene = $window.FindName('HomeScene')
    $scene.Visibility = if ($line -eq 'home-scene:on') { 'Visible' } else { 'Collapsed' }
    if ($probe) { [Console]::WriteLine('home-scene:' + $scene.Visibility) }
    return
  }
  if ($line -eq 'roaming:on') { $script:roaming = $true; return }
  if ($line -eq 'roaming:off') { $script:roaming = $false; Stop-Roaming; return }
  if ($probe -and $line -eq 'probe-motion') { Move-Pet; return }
  if ($probe -and $line.StartsWith('probe-character:')) {
    try { Read-Character $line.Substring(16) } catch { [Console]::WriteLine('character:invalid') }
    return
  }
  if ($line -eq 'clear-voice-draft') { Clear-VoiceDraft; return }
  if ($probe -and $line.StartsWith('probe-input:')) {
    $edit = ConvertFrom-Json -InputObject $line.Substring(12)
    $chatInput.Select($edit.start, $edit.length)
    $chatInput.SelectedText = $edit.text
    return
  }
  if ($probe -and $line -eq 'probe-read-input') {
    [Console]::WriteLine('input:' + (ConvertTo-Json -Compress -InputObject @{ text = $chatInput.Text; undo = $chatInput.CanUndo }))
    return
  }
  if ($line.StartsWith('draft:')) {
    if ((-not $chat.IsVisible -or -not $chat.IsActive) -and -not $probe) { return }
    $draft = ConvertFrom-Json -InputObject $line.Substring(6)
    if ($script:draftGrant -and $script:draftGrant -ne $draft.grant) { Clear-VoiceDraft }
    $start = $chatInput.Text.Length
    $separator = if ($start) { [Environment]::NewLine } else { '' }
    $remaining = $chatInput.MaxLength - $start - $separator.Length
    $text = [string]$draft.text
    if ($remaining -le 0 -or -not $text) { return }
    $count = [Math]::Min($text.Length, $remaining)
    if ([char]::IsHighSurrogate($text[$count - 1])) { $count-- }
    if ($count -le 0) { return }
    # Undo must never resurrect a removed transcript as manually typed text.
    $chatInput.IsUndoEnabled = $false
    if (-not $script:draftGrant) { $script:voiceMask = '0' * $start }
    $script:draftGrant = $draft.grant
    $chatInput.AppendText($separator + $text.Substring(0, $count))
    $script:voiceMask = $script:voiceMask.Substring(0, $start) + ('1' * ($chatInput.Text.Length - $start))
    $chatInput.CaretIndex = $chatInput.Text.Length
    return
  }
  if ($line.StartsWith('dialogue:')) {
    $view = ConvertFrom-Json -InputObject $line.Substring(9)
    $script:dialogueBusy = $view.mode -in 'running','busy' -or $view.presence.activity -eq 'web-activity' -or
      $view.playback -eq 'speaking' -or $view.recording -in 'opening','recording','transcribing'
    if ($script:dialogueBusy) { Stop-Roaming }
    $moodStyle = switch ($view.presence.mood) {
      'steady' { @{ color = '#B9E8FC'; label = '当前情绪：平稳' } }
      'bright' { @{ color = '#FFE486'; label = '当前情绪：明快' } }
      'quiet' { @{ color = '#AFAEFF'; label = '当前情绪：低缓' } }
      'expressive' { @{ color = '#F8BCE6'; label = '当前情绪：有起伏' } }
    }
    $mood.Visibility = if ($moodStyle) { 'Visible' } else { 'Collapsed' }
    $mood.ToolTip = if ($moodStyle) { $moodStyle.label } else { $null }
    if ($moodStyle) { $mood.Stroke = [System.Windows.Media.BrushConverter]::new().ConvertFromString($moodStyle.color) }
    [System.Windows.Automation.AutomationProperties]::SetName($mood, [string]$mood.ToolTip)
    $activity.Text = switch ($view.presence.activity) {
      'idle' { '空闲' }
      'web-activity' { '网页活动进行中' }
      'responding' { '正在回应' }
      'completed' { '已完成回复' }
      'failed' { '回复未完成' }
      'cancelled' { '已停止回复' }
      default { '' }
    }
    $activity.Visibility = if ($activity.Text) { 'Visible' } else { 'Collapsed' }
    if ($probe) {
      [Console]::WriteLine('presence:' + [string]$mood.ToolTip + '|' + $activity.Text)
    }
    $chatButton.IsEnabled = $view.mode -ne 'unavailable'
    $chatSend.IsEnabled = $view.mode -eq 'ready'
    $chatInput.IsEnabled = $view.mode -eq 'ready'
    $workingCapture = $view.recording -in 'opening','recording','transcribing'
    $chatStop.IsEnabled = $view.mode -eq 'running' -or $view.playback -eq 'speaking' -or $workingCapture
    $chatReset.IsEnabled = $view.mode -ne 'unavailable'
    $chatSpeak.Visibility = if ($view.playback) { 'Visible' } else { 'Collapsed' }
    $chatSpeak.IsEnabled = $view.playback -eq 'ready' -or $view.playback -eq 'failed'
    $chatSticker.Visibility = if ($view.sticker) { 'Visible' } else { 'Collapsed' }
    $chatSticker.IsEnabled = $view.mode -eq 'ready' -and $view.sticker -ne 'loading'
    if (-not $view.sticker) { Close-Sticker }
    $chatRecord.Visibility = if ($view.recording) { 'Visible' } else { 'Collapsed' }
    $chatRecord.IsEnabled = $view.recording -in 'ready','recording','failed','empty'
    $chatRecord.Content = if ($view.recording -eq 'recording') { '完成录音' } else { '录音' }
    $status = switch ($view.mode) {
      'running' { '心灵正在回应…' }
      'busy' { '对话暂不可用，请稍候。' }
      'unavailable' { '请在心灵设置中授权桌宠对话。' }
      default { if ($view.note -eq 'failed') { '本轮未完成。' } elseif ($view.note -eq 'cancelled') { '已停止。' } else { '' } }
    }
    $chatStatus.Text = if ($view.playback -eq 'speaking') { '正在准备或朗读…' }
      elseif ($view.playback -eq 'failed') { '无法朗读，请检查系统语音和播放设备。' } else { [string]$status }
    switch ($view.recording) {
      'opening' { $chatStatus.Text = '正在开启麦克风…' }
      'recording' { $chatStatus.Text = '录音中，最长 12 秒。切换窗口会取消。' }
      'transcribing' { $chatStatus.Text = '正在识别，结果将填入输入框。' }
      'failed' { $chatStatus.Text = '语音输入失败，请检查麦克风和本机语音识别。' }
      'empty' { $chatStatus.Text = '没有识别到可填写的文字。' }
    }
    switch ($view.sticker) {
      'loading' { $chatStatus.Text = '正在读取表情图库…' }
      'empty' { $chatStatus.Text = '在当前授权图库中没有可预览的图片。' }
      'failed' { $chatStatus.Text = '暂时无法读取表情图库。' }
    }
    if ($view.mode -eq 'unavailable') { Reset-ChatInput }
    $transcriptKey = ConvertTo-Json -Depth 3 -Compress -InputObject @($view.history)
    if ($transcriptKey -ne $script:transcriptKey) {
      $atBottom = $chatScroll.ScrollableHeight - $chatScroll.VerticalOffset -lt 12
      $previousScroll = $chatScroll.VerticalOffset
      $chatText.Children.Clear()
      foreach ($entry in $view.history) {
        Add-Bubble $entry.input $true
        if ($entry.text) { Add-Bubble $entry.text $false }
      }
      $chatScroll.UpdateLayout()
      if ($atBottom) { $chatScroll.ScrollToEnd() } else { $chatScroll.ScrollToVerticalOffset($previousScroll) }
      $script:transcriptKey = $transcriptKey
      if ($probe) { [Console]::WriteLine('messages:' + $chatText.Children.Count) }
    }
    if (-not $view.preview -or $view.mode -eq 'unavailable') {
      Close-Preview
      $script:previewKey = ''
    } elseif ($script:previewKey -ne $view.preview.id) {
      $script:previewKey = $view.preview.id
      if (($chat.IsVisible -and $chat.IsActive) -or $probe) {
        $replyPreviewText.Text = $view.preview.text
        $script:previewUntil = $now.AddSeconds(8)
        if ($probe) { [Console]::WriteLine('preview:open') } else { $replyPreview.IsOpen = $true }
      }
    }
    [Console]::WriteLine('dialogue:' + $view.mode)
    return
  }
  if ($line -eq 'stop-audio') { Stop-Audio; return }
  if ($line -eq 'close-sticker') { Close-Sticker; return }
  if ($line.StartsWith('sticker:') -and ($chat.IsVisible -or $probe)) {
    try {
      $preview = ConvertFrom-Json $line.Substring(8)
      $bytes = [Convert]::FromBase64String($preview.base64)
      $stream = [IO.MemoryStream]::new($bytes, $false)
      try {
        $bitmap = [Windows.Media.Imaging.BitmapImage]::new()
        $bitmap.BeginInit()
        $bitmap.CacheOption = [Windows.Media.Imaging.BitmapCacheOption]::OnLoad
        $bitmap.DecodePixelWidth = 360
        $bitmap.StreamSource = $stream
        $bitmap.EndInit()
        $bitmap.Freeze()
      } finally { $stream.Dispose() }
      $stickerImage.Source = $bitmap
      $stickerCaption.Text = $preview.caption
      [Windows.Automation.AutomationProperties]::SetName($stickerImage, [string]$preview.caption)
      $stickerCard.Visibility = 'Visible'
      if ($probe) { [Console]::WriteLine('sticker:ready') } else { $chatScroll.ScrollToEnd() }
    } catch {
      Close-Sticker
      [Console]::WriteLine('command:{"action":"sticker-render-failed"}')
      if ($probe) { [Console]::WriteLine('sticker:failed') }
    }
    return
  }
  if ($line.StartsWith('wave:')) {
    Stop-Audio
    if (-not $chat.IsVisible -and -not $probe) { return }
    $audioId = $line.Substring(5, 36)
    $separator = $line.IndexOf(':', 42)
    try {
      $bytes = [Convert]::FromBase64String($line.Substring($separator + 1))
      $script:levels = [Convert]::FromBase64String($line.Substring(42, $separator - 42))
      $script:audioStream = [IO.MemoryStream]::new($bytes)
      $script:audio = [System.Media.SoundPlayer]::new($script:audioStream)
      $script:audio.Load()
      if (-not $probe) { $script:audio.Play() }
      $script:audioClock.Restart()
      [Console]::WriteLine('audio:loaded:' + $audioId)
    } catch { Stop-Audio; [Console]::WriteLine('audio:failed:' + $audioId) }
    return
  }
  switch -Exact ($line) {
    'connected' { $script:caption.Text = '已连接'; $color = '#FC5DC9EF' }
    'write-frozen' { $script:caption.Text = '记忆写入已暂停'; $color = '#FFF6C778' }
    'offline' { $script:caption.Text = '暂未连接'; $color = '#FFA1ABC5' }
    default { return }
  }
  if ($script:last -ne $line) {
    $script:last = $line
    if ($line -ne 'connected') { Stop-Roaming; Close-Preview; Close-Sticker }
    $script:presence.Fill = [System.Windows.Media.BrushConverter]::new().ConvertFromString($color)
    $animation = [System.Windows.Media.Animation.DoubleAnimation]::new(0.55, 1.0, [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(340)))
    $script:presence.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $animation)
    [Console]::WriteLine('state:' + $line)
  }
})
$window.Add_MouseLeftButtonDown({
  Stop-Roaming
  $script:dragging = $true
  try {
    $window.DragMove()
    Place-Pet $false $true
  } catch [InvalidOperationException] {} finally { $script:dragging = $false }
  $script:nextMove = [DateTime]::UtcNow.AddSeconds(24)
})
$window.Add_KeyDown({ param($sender, $eventArgs) if ($eventArgs.Key -eq 'Escape') { $window.Close() } })
$menu = [System.Windows.Controls.ContextMenu]::new()
$menu.Add_Opened({ Stop-Roaming })
$homeItem = [System.Windows.Controls.MenuItem]::new()
$homeItem.Header = '重置到主屏'
$homeItem.Add_Click({ Stop-Roaming; Place-Pet $true $true })
[void]$menu.Items.Add($homeItem)
$loadCharacter = [System.Windows.Controls.MenuItem]::new()
$loadCharacter.Header = '载入角色包…'
$loadCharacter.Add_Click({
  $file = [Microsoft.Win32.OpenFileDialog]::new()
  $file.Filter = '心灵角色包 (*.psyche-pet.json)|*.psyche-pet.json'
  $file.CheckFileExists = $true
  if ($file.ShowDialog($window) -ne $true) { return }
  try {
    if ($file.FileName -notmatch '^[A-Za-z]:\\' -or [IO.DriveInfo]::new([IO.Path]::GetPathRoot($file.FileName)).DriveType -eq 'Network') {
      throw 'PET_CHARACTER_LOCATION'
    }
    $stream = [IO.File]::Open($file.FileName, 'Open', 'Read', 'Read')
    try {
      if ($stream.Length -gt 2048) { throw 'PET_CHARACTER_SIZE' }
      $reader = [IO.StreamReader]::new($stream, [Text.UTF8Encoding]::new($false, $true), $false)
      try { Read-Character $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
  } catch { [void][System.Windows.MessageBox]::Show($window, '无法载入角色包，请检查文件格式和颜色。', '心灵桌宠') }
})
[void]$menu.Items.Add($loadCharacter)
$quit = [System.Windows.Controls.MenuItem]::new()
$quit.Header = '关闭桌面状态窗'
$quit.Add_Click({ $window.Close() })
[void]$menu.Items.Add($quit)
$window.ContextMenu = $menu
$window.Add_Closing({ $script:quitting = $true })
$window.Add_Closed({ $timer.Stop(); $app.Shutdown() })
$script:caption.Text = '暂未连接'
Show-Character $builtIn.sprout
if (-not $probe) { $window.Show() }
$timer.Start()
[Console]::WriteLine('ready')
try { [void]$app.Run() } finally { Stop-Audio; $script:inputReader.Dispose() }
`

export function openPetDesktopWindow(options: { probe?: boolean; observed?: (state: PetConnection) => void;
  observedDialogue?: (mode: PetDialogueView['mode']) => void; observedAudio?: (id: string, state: 'loaded' | 'failed') => void;
  position?: { x: number; y: number }; savePosition?: (x: number, y: number) => boolean;
  probeScreens?: boolean; observedPosition?: (x: number, y: number) => void;
  observedMouth?: (level: number) => void;
  observedInterval?: (milliseconds: number) => void;
  observedPresence?: (mood: string, activity: string) => void;
  observedHomeScene?: (visible: boolean) => void;
  observedCharacter?: (value: { name: string; shape: string } | null) => void;
  observedMotion?: (left: number) => void;
  observedInput?: (input: { text: string; undo: boolean }) => void;
  observedMessages?: (count: number) => void;
  observedPreview?: (visible: boolean) => void;
  observedSticker?: (status: 'ready' | 'hidden' | 'failed') => void;
  command?: (command: PetDesktopCommand) => void } = {}) {
  const root = process.env.SystemRoot
  if (process.platform !== 'win32' || !root || !win32.isAbsolute(root)) throw new Error('PET_WINDOW_UNSUPPORTED')
  const point = options.position
  const start = point && [point.x, point.y].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 999999)
    ? `$savedX = ${Number(point.x)}\n$savedY = ${Number(point.y)}` : '$savedX = $null'
  const script = `$probe = $${options.probe ? 'true' : 'false'}\n$script:virtualScreens = ${options.probe && options.probeScreens ? 2 : 0}\n${start}\n${DESKTOP_SCRIPT}`
  const executable = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const encoded = Buffer.from(DESKTOP_BOOTSTRAP, 'utf16le').toString('base64')
  const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  child.stdin.write(`${Buffer.from(script, 'utf8').toString('base64')}\n`)
  const lines = createInterface({ input: child.stdout })
  let windowReady!: () => void
  let windowFailed!: (reason: Error) => void
  const ready = new Promise<void>((resolve, reject) => { windowReady = resolve; windowFailed = reject })
  let live = false
  let closed = false
  const timeout = setTimeout(() => { windowFailed(new Error('PET_WINDOW_START_TIMEOUT')); child.kill() }, 7000)
  timeout.unref()
  const stopped = new Promise<void>((resolve) => child.once('close', () => {
    closed = true
    live = false
    clearTimeout(timeout)
    lines.close()
    windowFailed(new Error('PET_WINDOW_CLOSED'))
    resolve()
  }))
  child.on('error', () => windowFailed(new Error('PET_WINDOW_UNAVAILABLE')))
  lines.on('line', (line) => {
    if (line === 'ready' && !live && !closed) {
      live = true
      clearTimeout(timeout)
      windowReady()
    } else if (line === 'state:connected' || line === 'state:offline' || line === 'state:write-frozen') {
      options.observed?.(line.slice(6) as PetConnection)
    } else if (/^dialogue:(?:unavailable|ready|running|busy)$/u.test(line)) {
      options.observedDialogue?.(line.slice(9) as PetDialogueView['mode'])
    } else if (/^audio:(loaded|failed):[a-f0-9-]{36}$/u.test(line)) {
      options.observedAudio?.(line.slice(13), line.startsWith('audio:loaded:') ? 'loaded' : 'failed')
    } else if (options.probe && /^interval:(40|160)$/u.test(line)) {
      options.observedInterval?.(Number(line.slice(9)))
    } else if (options.probe && /^mouth:(?:\d{1,2}|100)$/u.test(line)) {
      options.observedMouth?.(Number(line.slice(6)))
    } else if (options.probe && line.startsWith('input:')) {
      options.observedInput?.(JSON.parse(line.slice(6)))
    } else if (options.probe && line.startsWith('presence:')) {
      const [mood = '', activity = ''] = line.slice(9).split('|', 2)
      options.observedPresence?.(mood, activity)
    } else if (options.probe && line.startsWith('home-scene:')) {
      options.observedHomeScene?.(line === 'home-scene:Visible')
    } else if (options.probe && line.startsWith('character:')) {
      const [name, shape] = line.slice(10).split('|', 2)
      options.observedCharacter?.(name && shape ? { name, shape } : null)
    } else if (/^(?:save-)?position:-?\d{1,6},-?\d{1,6}$/u.test(line)) {
      const [x, y] = line.slice(line.indexOf(':') + 1).split(',').map(Number)
      if (line.startsWith('save-') && live && !closed) {
        const saved = options.savePosition?.(x!, y!)
        child.stdin.write(saved ? 'position-saved\n' : 'position-unsaved\n')
      } else if (options.probe) options.observedPosition?.(x!, y!)
    } else if (options.probe && line.startsWith('motion:')) {
      const left = Number(line.slice(7))
      if (Number.isFinite(left)) options.observedMotion?.(left)
    } else if (options.probe && /^messages:\d{1,2}$/u.test(line)) {
      options.observedMessages?.(Number(line.slice(9)))
    } else if (options.probe && (line === 'preview:open' || line === 'preview:closed')) {
      options.observedPreview?.(line === 'preview:open')
    } else if (options.probe && (line === 'sticker:ready' || line === 'sticker:hidden' || line === 'sticker:failed')) {
      options.observedSticker?.(line.slice(8) as 'ready' | 'hidden' | 'failed')
    } else if (line.startsWith('command:') && line.length <= 10_000) {
      try {
        const request = JSON.parse(line.slice(8)) as Partial<{ action: string; text: string; draftGrant: string }> | null
        if (request?.action === 'send' && typeof request.text === 'string' && request.text.length <= 1200) {
          if (request.draftGrant !== undefined && typeof request.draftGrant !== 'string') return
          options.command?.({ action: 'send', text: request.text, draftGrant: request.draftGrant })
        } else if (request?.action === 'stop' || request?.action === 'reset' || request?.action === 'speak' ||
            request?.action === 'stop-voice' || request?.action === 'record' ||
            request?.action === 'cancel-recording' || request?.action === 'hide-preview' ||
            request?.action === 'sticker' || request?.action === 'hide-sticker' || request?.action === 'sticker-render-failed') {
          options.command?.({ action: request.action })
        }
      } catch { /* ignore incomplete native messages */ }
    }
  })
  return {
    ready,
    stopped,
    live: () => live,
    showState(state: PetConnection) { if (live && !closed) child.stdin.write(`${state}\n`) },
    showCharacter(character: PetCharacter) { if (live && !closed) child.stdin.write(`character:${character}\n`) },
    setHomeScene(enabled: boolean) { if (live && !closed) child.stdin.write(enabled ? 'home-scene:on\n' : 'home-scene:off\n') },
    setRoaming(enabled: boolean) { if (live && !closed) child.stdin.write(enabled ? 'roaming:on\n' : 'roaming:off\n') },
    probePlacement(action: 'home' | 'unplug' | { x: number; y: number }) {
      if (!options.probe || !live || closed) return
      if (typeof action === 'string') child.stdin.write(`probe-${action}\n`)
      else if (Number.isSafeInteger(action.x) && Number.isSafeInteger(action.y)) child.stdin.write(`probe-drag:${action.x},${action.y}\n`)
    },
    probeMotion() { if (options.probe && live && !closed) child.stdin.write('probe-motion\n') },
    probeCharacter(source: string) {
      if (options.probe && live && !closed && source.length <= 2048) {
        child.stdin.write(`probe-character:${source.replace(/[\r\n]/gu, ' ')}\n`)
      }
    },
    showDialogue(view: PetDialogueView) { if (live && !closed) child.stdin.write(`dialogue:${JSON.stringify(view)}\n`) },
    addDraft(text: string, grant: string) {
      if (live && !closed) child.stdin.write(`draft:${JSON.stringify({ text, grant })}\n`)
    },
    clearVoiceDraft() { if (live && !closed) child.stdin.write('clear-voice-draft\n') },
    probeInput(edit?: { start: number; length: number; text: string }) {
      if (options.probe && live && !closed) child.stdin.write(edit ? `probe-input:${JSON.stringify(edit)}\n` : 'probe-read-input\n')
    },
    showSticker(sticker: { base64: string; caption: string } | null) {
      if (!live || closed) return
      if (!sticker || sticker.base64.length > 1_398_104 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(sticker.base64)) {
        child.stdin.write('close-sticker\n')
        return
      }
      child.stdin.write(`sticker:${JSON.stringify({ base64: sticker.base64, caption: sticker.caption.slice(0, 160) })}\n`)
    },
    playAudio(id: string, wave: string) {
      if (!live || closed || !/^[a-f0-9-]{36}$/u.test(id) || wave.length > 2_671_000 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(wave)) {
        throw new Error('PET_AUDIO_UNAVAILABLE')
      }
      const levels = Buffer.from(speechLevels(Buffer.from(wave, 'base64'))).toString('base64')
      child.stdin.write(`wave:${id}:${levels}:${wave}\n`)
    },
    stopAudio() { if (live && !closed) child.stdin.write('stop-audio\n') },
    async close(): Promise<void> {
      if (!closed) child.stdin.end('quit\n')
      const kill = setTimeout(() => child.kill(), 2000)
      kill.unref()
      try { await stopped } finally { clearTimeout(kill) }
    },
  }
}
