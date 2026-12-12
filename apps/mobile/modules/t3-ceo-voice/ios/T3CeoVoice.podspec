Pod::Spec.new do |s|
  s.name = 'T3CeoVoice'
  s.version = '1.0.0'
  s.summary = 'Voice-processing microphone and low-latency player for CEO mode voice.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  # The Swift engine calls the Objective-C exception catcher through the module's own header.
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '*.{h,m,swift}'
  s.frameworks = 'AVFoundation', 'MediaPlayer'
end
