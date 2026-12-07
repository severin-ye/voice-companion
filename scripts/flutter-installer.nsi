Unicode true
!include "MUI2.nsh"
!include "StrFunc.nsh"
${StrStr}
Name "语音陪伴助手 ${PRODUCT_VERSION}"
OutFile "${OUTPUT_DIR}\语音陪伴助手 Setup ${PRODUCT_VERSION}.exe"
InstallDir "$LOCALAPPDATA\Programs\sumoer-companion-flutter"
RequestExecutionLevel user
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\sumoer.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
Function .onVerifyInstDir
  GetFullPathName $0 "$INSTDIR"
  GetFullPathName $1 "$APPDATA\sumoer-companion"
  ${StrStr} $2 "$1\" "$0\"
  StrCmp $2 "$1\" invalid
  ${StrStr} $2 "$0\" "$1\"
  StrCmp $2 "$0\" invalid
  GetFullPathName $1 "$PROFILE\.sumoer-companion"
  ${StrStr} $2 "$1\" "$0\"
  StrCmp $2 "$1\" invalid
  ${StrStr} $2 "$0\" "$1\"
  StrCmp $2 "$0\" invalid
  Return
  invalid:
    Abort
FunctionEnd
Section
  Call .onVerifyInstDir
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${APP_SOURCE}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\语音陪伴助手.lnk" "$INSTDIR\sumoer.exe"
  CreateDirectory "$SMPROGRAMS\语音陪伴助手"
  CreateShortcut "$SMPROGRAMS\语音陪伴助手\语音陪伴助手.lnk" "$INSTDIR\sumoer.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SumoerFlutter" "DisplayName" "语音陪伴助手"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SumoerFlutter" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SumoerFlutter" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  ; Exact compiled payload manifest; user files and nonempty directories stay.
  !include "${OUTPUT_DIR}\uninstall-payload.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$DESKTOP\语音陪伴助手.lnk"
  Delete "$SMPROGRAMS\语音陪伴助手\语音陪伴助手.lnk"
  RMDir "$SMPROGRAMS\语音陪伴助手"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SumoerFlutter"
SectionEnd
