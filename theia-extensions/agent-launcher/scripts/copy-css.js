const fs = require('fs')
const path = require('path')

const files = ['native-agent-chat.css']
const sourceDir = path.join(__dirname, '..', 'src', 'electron-browser')
const targetDir = path.join(__dirname, '..', 'lib', 'electron-browser')

fs.mkdirSync(targetDir, { recursive: true })
for (const file of files) {
  fs.copyFileSync(path.join(sourceDir, file), path.join(targetDir, file))
}

const iconDir = 'icons'
fs.mkdirSync(path.join(targetDir, iconDir), { recursive: true })
for (const file of ['antigravity.svg', 'gemini.svg', 'qwen-code.svg', 'opencode-light.svg', 'opencode-dark.svg', 'pi.svg', 'zcode.png']) {
  fs.copyFileSync(path.join(sourceDir, iconDir, file), path.join(targetDir, iconDir, file))
}
