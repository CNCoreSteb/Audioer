; Audioer 安装程序的自定义脚本（electron-builder.yml 的 nsis.include）。
;
; 安装版为全机安装（默认 C:\Program Files\Audioer，安装 / 卸载以管理员权限运行），不使用 %LOCALAPPDATA%：
; - 数据默认在安装目录下的 data\（模型、任务、录音；精简版首次运行时把运行环境装在 data\runtime）
; - 完整版预装的运行环境在安装目录下的 runtime\（Qwen3-ASR 等运行组件按需装进其中）
; Program Files 下普通用户默认只读，所以安装时给这两个目录开放写权限；卸载与升级时保留 data\。
; 升级（含应用内自动更新，它用精简安装程序升级完整版）时保留 runtime\：旧版本的卸载程序把它改名为 runtime.keep，
; 新版本装好后放回；新安装包自带运行环境（完整版）时以新的为准，删除旧的。

; 是否以 --updated 运行：新版本的安装程序以 --updated 运行旧版本的卸载程序；应用内自动更新也以 --updated 运行安装程序。
; 用 FileFunc 的 GetParameters / GetOptions 判断（electron-builder 模板在安装与卸载程序中都用它们解析参数）
!macro audioerIsUpdated OUT
  Push $R8
  Push $R9
  ${GetParameters} $R9
  ClearErrors
  ${GetOptions} $R9 "--updated" $R8
  ${If} ${Errors}
    StrCpy $R9 "0"
  ${Else}
    StrCpy $R9 "1"
  ${EndIf}
  Exch $R9
  Exch
  Pop $R8
  Pop ${OUT}
!macroend

; 给普通用户（BUILTIN\Users，用 SID 表示以免受系统语言影响）开放目录的修改权限。
; (OI)(CI)：由其中已有和新建的子目录、文件继承（Windows 自动传播到已有子项，无需 /T 逐个处理，
; 完整版的运行环境有数万个文件）
; 使用 $0 前先保存、结束后恢复：安装段在 customInstall 之后还有模板自己的逻辑
!macro audioerGrantUsersModify DIR
  Push $0
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "${DIR}" /grant *S-1-5-32-545:(OI)(CI)M /C /Q'
  Pop $0
  ${If} $0 != 0
    DetailPrint "icacls ${DIR}: $0"
    ${IfNot} ${Silent}
      ; 安装程序界面随系统语言，这里中英双语
      MessageBox MB_OK|MB_ICONEXCLAMATION "无法为以下目录设置写权限（icacls 返回 $0），Audioer 可能无法保存数据，可在“设置 → 后端”中改用其他数据目录。$\r$\nCould not grant write access (icacls returned $0). Audioer may be unable to save data; choose another data folder in Settings → Backend.$\r$\n$\r$\n${DIR}"
    ${EndIf}
  ${EndIf}
  Pop $0
!macroend

!macro customInstall
  CreateDirectory "$INSTDIR\data"
  !insertmacro audioerGrantUsersModify "$INSTDIR\data"
  ; 升级前保留下来的运行环境：这次的安装包自带运行环境（完整版）时删除旧的，否则放回原处
  ${If} ${FileExists} "$INSTDIR\runtime.keep\*.*"
    ${If} ${FileExists} "$INSTDIR\runtime\*.*"
      RMDir /r "$INSTDIR\runtime.keep"
    ${Else}
      Rename "$INSTDIR\runtime.keep" "$INSTDIR\runtime"
    ${EndIf}
  ${EndIf}
  ; 只有完整版有预装的运行环境（含升级时保留下来的）
  ${If} ${FileExists} "$INSTDIR\runtime\*.*"
    !insertmacro audioerGrantUsersModify "$INSTDIR\runtime"
  ${EndIf}
!macroend

; 卸载与升级（新版本安装前会以 --updated 运行旧版本的卸载程序）：删除安装目录中除 data\ 以外的全部内容，
; 升级时另外保留运行环境（runtime\ 改名为 runtime.keep，由新版本的 customInstall 放回）。
; 取代 electron-builder 默认的 RMDir /r $INSTDIR（它会连同 data\ 中的模型与任务一起删除）。
!macro customRemoveFiles
  ; 先离开安装目录，否则当前目录无法删除
  SetOutPath $TEMP
  Push $R0
  Push $R1
  Push $R2
  ; $R2：升级时额外保留的目录名（不升级时为空，不会与任何文件名相同）
  StrCpy $R2 ""
  !insertmacro audioerIsUpdated $R0
  ${If} $R0 == "1"
    StrCpy $R2 "runtime.keep"
    ${If} ${FileExists} "$INSTDIR\runtime\*.*"
      ; 上次升级中断时留下的副本：以当前的运行环境为准
      RMDir /r "$INSTDIR\runtime.keep"
      ; 同一磁盘上改名是瞬间完成的（完整版的运行环境有数万个文件）；失败（文件被占用等）时随旧版本一起删除，
      ; 应用会提示重新安装运行环境
      ClearErrors
      Rename "$INSTDIR\runtime" "$INSTDIR\runtime.keep"
      ${If} ${Errors}
        DetailPrint "runtime: rename failed, removing"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  FindFirst $R0 $R1 "$INSTDIR\*.*"
  ${DoWhile} $R1 != ""
    ; NSIS 的字符串比较不区分大小写，Data 等写法同样保留
    ${If} $R1 != "."
    ${AndIf} $R1 != ".."
    ${AndIf} $R1 != "data"
    ${AndIf} $R1 != $R2
      ${If} ${FileExists} "$INSTDIR\$R1\*.*"
        RMDir /r "$INSTDIR\$R1"
      ${Else}
        Delete "$INSTDIR\$R1"
      ${EndIf}
    ${EndIf}
    FindNext $R0 $R1
  ${Loop}
  FindClose $R0
  Pop $R2
  Pop $R1
  Pop $R0
  ; 没有 data\ 时安装目录已空，一并删除；有 data\ 或保留的运行环境时保留（不加 /r，非空目录不会被删除）
  RMDir "$INSTDIR"
!macroend
