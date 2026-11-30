Pod::Spec.new do |s|
  s.name = 'T3QuickReplies'
  s.version = '1.0.0'
  s.summary = 'Answers T3 Fork notification buttons without opening the app.'
  s.description = 'Sends a tapped quick-reply button to the computer that sent the alert, from native code, because expo-notifications ends the tap before JavaScript could finish a request.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.dependency 'ExpoNotifications'
  s.source_files = '*.swift'
end
