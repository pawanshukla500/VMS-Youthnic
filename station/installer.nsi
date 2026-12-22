; Per-user installer for PVMS Station: no administrator rights needed, and an
; update can run by itself while the station is idle.
;   makensis /DVERSION=1.0.0 /DSOURCE=<build folder> /DOUTFILE=<setup.exe> installer.nsi
; Setup switches: /S silent, /RESTART start the app afterwards (with /HIDDEN in
; the tray), /D=<folder> install elsewhere (last argument).
Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

!define APP "PVMS Station"
!define EXE "PVMS Station.exe"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PVMSStation"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

Name "${APP}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\${APP}"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails nevershow

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APP}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "${APP} setup"
VIAddVersionKey "LegalCopyright" "PVMS"

!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Start PVMS Station"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ReadRegDWORD $0 HKLM "SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full" "Release"
  ${If} $0 < 528040
    MessageBox MB_ICONSTOP "PVMS Station needs Microsoft .NET Framework 4.8 (part of Windows 10 and 11). Run Windows Update, then try again." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

; A failed silent update must not leave the station without the app.
Function .onInstFailed
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/RESTART" $R1
  ${IfNot} ${Errors}
  ${AndIf} ${FileExists} "$INSTDIR\${EXE}"
    Exec '"$INSTDIR\${EXE}" --hidden'
  ${EndIf}
FunctionEnd

; The running app is never killed: a recording could be in progress. The app
; quits by itself when it starts an update.
Function WaitForApp
  again:
  StrCpy $1 0
  wait:
  ${IfNot} ${FileExists} "$INSTDIR\${EXE}"
    Return
  ${EndIf}
  ClearErrors
  Delete "$INSTDIR\${EXE}"
  ${IfNot} ${Errors}
    Return
  ${EndIf}
  IntOp $1 $1 + 1
  ${If} $1 < 60
    Sleep 1000
    Goto wait
  ${EndIf}
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Close PVMS Station (right-click its icon near the clock, then Quit), then press Retry." /SD IDCANCEL IDRETRY again
  SetErrorLevel 2
  Abort
FunctionEnd

Section "Install"
  SetOutPath "$INSTDIR"
  Call WaitForApp
  File "${SOURCE}\${EXE}"
  File "${SOURCE}\${EXE}.config"
  File "${SOURCE}\config.json"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateShortCut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\${EXE}"
  CreateShortCut "$DESKTOP\${APP}.lnk" "$INSTDIR\${EXE}"
  ; Starts with Windows in the tray, so queued videos upload after a restart.
  WriteRegStr HKCU "${RUN_KEY}" "${APP}" '"$INSTDIR\${EXE}" --hidden'

  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "PVMS"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1

  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/RESTART" $R1
  ${IfNot} ${Errors}
    ClearErrors
    ${GetOptions} $R0 "/HIDDEN" $R1
    ${If} ${Errors}
      Exec '"$INSTDIR\${EXE}"'
    ${Else}
      Exec '"$INSTDIR\${EXE}" --hidden'
    ${EndIf}
  ${EndIf}
SectionEnd

Section "Uninstall"
  ClearErrors
  Delete "$INSTDIR\${EXE}"
  ${If} ${Errors}
    MessageBox MB_ICONEXCLAMATION "Close PVMS Station (right-click its icon near the clock, then Quit) and uninstall again." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  Delete "$INSTDIR\${EXE}.config"
  Delete "$INSTDIR\config.json"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${APP}.lnk"
  Delete "$DESKTOP\${APP}.lnk"
  DeleteRegValue HKCU "${RUN_KEY}" "${APP}"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  ; %LOCALAPPDATA%\PVMS Station stays: it holds videos not uploaded yet.
SectionEnd
