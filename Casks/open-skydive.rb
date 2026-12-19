cask "open-skydive" do
  version "0.6.2"
  sha256 "4a14410b1a5a4dc388afd0d1012c9a523978ef103f8dc26eabc88997f73c3c74"

  url "https://github.com/Valen-Team/open-skydive/releases/download/v#{version}/Open-Skydive-#{version}-mac-arm64.dmg"
  name "Open Skydive"
  desc "Steer a desktop with speech, text and live annotations"
  homepage "https://github.com/Valen-Team/open-skydive"

  depends_on arch: :arm64
  depends_on macos: ">= :sonoma"

  app "Open Skydive.app"

  postflight do
    system_command "/usr/bin/xattr",
                   args: ["-dr", "com.apple.quarantine", "#{appdir}/Open Skydive.app"]
  end

  zap trash: [
    "~/Library/Application Support/open-skydive",
    "~/Library/Preferences/org.valenteam.open-skydive.plist",
    "~/.cache/open-skydive",
  ]
end
