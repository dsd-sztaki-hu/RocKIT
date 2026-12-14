#!/usr/bin/env node

/**
 * Loads RocKIT's local development configuration and starts the browser app.
 */

const { spawn } = require('child_process')
const AppSetup = require('./app-setup')

async function main() {
    try {
        if (process.env.ROCKIT_GOOGLE_OAUTH_WEB_REDIRECT_URI?.startsWith('https://localhost:3000/')) {
            console.log('[AppSetup] Local Google Drive OAuth configured; starting the HTTPS browser entry.');
            await require('./start-browser-oauth-dev').main();
            return;
        }
        const appSetup = new AppSetup()
        appSetup.initializeFileSystem()
        await appSetup.cleanOrphanedApiKeys()

        const command = process.platform === 'win32'
            ? (process.env.ComSpec || 'cmd.exe')
            : 'yarn'
        const forwarded = process.argv.slice(2)
        const args = process.platform === 'win32'
            ? ['/d', '/c', 'yarn.cmd', 'workspace', 'browser-app', 'start', '--', ...forwarded]
            : ['workspace', 'browser-app', 'start', '--', ...forwarded]
        const child = spawn(command, args, {
            env: appSetup.getEnv(),
            stdio: 'inherit',
        })

        child.on('error', error => {
            console.error('Failed to launch the browser workspace:', error)
            process.exit(1)
        })
        child.on('close', code => process.exit(code ?? 1))
    } catch (error) {
        console.error('Failed to start the browser application:', error)
        process.exit(1)
    }
}

if (require.main === module) {
    void main()
}
