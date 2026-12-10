; Audioer 安装程序的自定义脚本（electron-builder.yml 的 nsis.include）。
;
; 安装版为全机安装（默认 C:\Program Files\Audioer，安装 / 卸载以管理员权限运行），不使用 %LOCALAPPDATA%：
; - 数据默认在安装目录下的 data\（模型、任务、录音；精简版首次运行时把运行环境装在 data\runtime）
; - 完整版预装的运行环境在安装目录下的 runtime\（Qwen3-ASR 等运行组件按需装进其中）
; Program Files 下普通用户默认只读，所以安装时给这两个目录开放写权限；卸载与升级时保留 data\。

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
  ; 只有完整版有预装的运行环境
  ${If} ${FileExists} "$INSTDIR\runtime\*.*"
    !insertmacro audioerGrantUsersModify "$INSTDIR\runtime"
  ${EndIf}
!macroend

; 卸载与升级（新版本安装前会以 --updated 运行旧版本的卸载程序）：删除安装目录中除 data\ 以外的全部内容。
; 取代 electron-builder 默认的 RMDir /r $INSTDIR（它会连同 data\ 中的模型与任务一起删除）。
!macro customRemoveFiles
  ; 先离开安装目录，否则当前目录无法删除
  SetOutPath $TEMP
  Push $R0
  Push $R1
  FindFirst $R0 $R1 "$INSTDIR\*.*"
  ${DoWhile} $R1 != ""
    ; NSIS 的字符串比较不区分大小写，Data 等写法同样保留
    ${If} $R1 != "."
    ${AndIf} $R1 != ".."
    ${AndIf} $R1 != "data"
      ${If} ${FileExists} "$INSTDIR\$R1\*.*"
        RMDir /r "$INSTDIR\$R1"
      ${Else}
        Delete "$INSTDIR\$R1"
      ${EndIf}
    ${EndIf}
    FindNext $R0 $R1
  ${Loop}
  FindClose $R0
  Pop $R1
  Pop $R0
  ; 没有 data\ 时安装目录已空，一并删除；有 data\ 时保留（不加 /r，非空目录不会被删除）
  RMDir "$INSTDIR"
!macroend
