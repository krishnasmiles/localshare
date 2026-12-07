; Windows treats new Wi-Fi as "Public" and silently blocks incoming connections.
; Without this rule other people could see you but never send you anything.
!macro customInstall
  nsExec::Exec 'netsh advfirewall firewall delete rule name="LocalShare"'
  nsExec::Exec 'netsh advfirewall firewall add rule name="LocalShare" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" enable=yes profile=any'
!macroend
!macro customUnInstall
  nsExec::Exec 'netsh advfirewall firewall delete rule name="LocalShare"'
!macroend
