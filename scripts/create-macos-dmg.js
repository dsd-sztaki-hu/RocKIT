#!/usr/bin/env node

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { executeAppBuilderAsJson } = require('app-builder-lib/out/util/appBuilder');

const arch = process.argv[2];

if (process.platform !== 'darwin') {
    throw new Error('macOS DMG creation requires macOS.');
}

if (!['arm64', 'x64'].includes(arch)) {
    throw new Error('Expected target architecture "arm64" or "x64".');
}

const root = path.resolve(__dirname, '..');
const electronPackage = require(path.join(root, 'electron-app', 'package.json'));
const productName = electronPackage.build.productName;
const distDir = path.join(root, 'electron-app', 'dist');
const appDirectory = arch === 'arm64' ? 'mac-arm64' : 'mac';
const appPath = path.join(distDir, appDirectory, productName + '.app');
const artifactName = productName + '-' + electronPackage.version + (arch === 'arm64' ? '-arm64' : '') + '.dmg';
const artifactPath = path.join(distDir, artifactName);
const metadataPath = path.join(distDir, 'latest-mac.yml');
const frameworkRelativePath = path.join(
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Versions',
    'A',
    'Electron Framework'
);

function runCaptured(command, args) {
    const result = spawnSync(command, args, { encoding: 'utf8' });

    if (result.error || result.status !== 0) {
        const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
        throw new Error(
            result.error?.message ||
                command + ' exited with ' + result.status + (output ? ':\n' + output : '')
        );
    }

    return result.stdout || '';
}

function supportsDiskutilImageCreate() {
    const result = spawnSync('diskutil', ['help', 'image', 'create', 'from'], { encoding: 'utf8' });
    return !result.error && result.status === 0 && result.stdout.includes('Create a disk image from');
}

function createDiskImage(sourcePath, imagePath, useDiskutil) {
    if (useDiskutil) {
        runCaptured('diskutil', [
            'image',
            'create',
            'from',
            '--format',
            'UDZO',
            '--volumeName',
            productName,
            sourcePath,
            imagePath
        ]);
        return;
    }

    runCaptured('hdiutil', [
        'create',
        '-volname',
        productName,
        '-srcfolder',
        sourcePath,
        '-fs',
        'HFS+',
        '-format',
        'UDZO',
        '-ov',
        imagePath
    ]);
}

function attachDiskImage(imagePath, mountPath, scratchPath, useDiskutil) {
    if (useDiskutil) {
        const plistOutput = runCaptured('diskutil', [
            'image',
            'attach',
            '--plist',
            '--nobrowse',
            '--readOnly',
            '--mountPoint',
            mountPath,
            imagePath
        ]);
        const plistPath = path.join(scratchPath, 'attach.plist');
        fs.writeFileSync(plistPath, plistOutput);
        const attachment = JSON.parse(runCaptured('plutil', ['-convert', 'json', '-o', '-', plistPath]));
        const entities = attachment['system-entities'] || [];
        const diskEntry = entities.find(entity => /^disk\d+$/.test(entity['dev-entry'] || ''));

        if (!diskEntry) {
            throw new Error('diskutil attached the DMG without returning its disk device.');
        }

        return diskEntry['dev-entry'];
    }

    fs.mkdirSync(mountPath);
    const output = runCaptured('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mountPath, imagePath]);
    const match = output.match(/^\/dev\/(disk\d+)\b/m);

    if (!match) {
        throw new Error('hdiutil attached the DMG without returning its disk device.');
    }

    return match[1];
}

function detachDiskImage(device, useDiskutil) {
    runCaptured(useDiskutil ? 'diskutil' : 'hdiutil', [useDiskutil ? 'eject' : 'detach', device]);
}

function verifyDiskImage(imagePath, mountPath, scratchPath, useDiskutil) {
    let device;

    try {
        device = attachDiskImage(imagePath, mountPath, scratchPath, useDiskutil);

        const stagedAppPath = path.join(mountPath, productName + '.app');
        const frameworkPath = path.join(stagedAppPath, frameworkRelativePath);
        const applicationsLink = path.join(mountPath, 'Applications');

        if (!fs.existsSync(frameworkPath)) {
            throw new Error('The DMG is missing Electron Framework at ' + frameworkRelativePath + '.');
        }

        if (!fs.lstatSync(applicationsLink).isSymbolicLink()) {
            throw new Error('The DMG is missing its Applications shortcut.');
        }

        const fileDescription = runCaptured('file', [frameworkPath]);
        const expectedArchitecture = arch === 'arm64' ? 'arm64' : 'x86_64';

        if (!fileDescription.includes(expectedArchitecture)) {
            throw new Error(
                'The DMG framework architecture does not match ' + arch + ': ' + fileDescription.trim()
            );
        }
    } finally {
        if (device) {
            detachDiskImage(device, useDiskutil);
        }
    }
}

function sha512(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha512');
        const stream = fs.createReadStream(filePath);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('base64')));
    });
}

function updateMacMetadata(metadata, digest, size) {
    const dmgEntries = [...metadata.matchAll(/^  - url: ([^\n]+\.dmg)\n    sha512: [^\n]+\n    size: \d+/gm)];

    if (dmgEntries.length !== 1) {
        throw new Error('Expected one DMG entry in latest-mac.yml, found ' + dmgEntries.length + '.');
    }

    const [entry, url] = dmgEntries[0];
    const replacement = '  - url: ' + url + '\n    sha512: ' + digest + '\n    size: ' + size;
    return metadata.replace(entry, replacement);
}

async function main() {
    const sourceFrameworkPath = path.join(appPath, frameworkRelativePath);

    if (!fs.existsSync(sourceFrameworkPath)) {
        throw new Error('The staged app is missing Electron Framework at ' + sourceFrameworkPath + '.');
    }

    if (!fs.existsSync(metadataPath)) {
        throw new Error('Missing macOS update metadata at ' + metadataPath + '.');
    }

    const scratchPath = fs.mkdtempSync(path.join(distDir, '.rockit-macos-dmg-' + arch + '-'));
    const stagePath = path.join(scratchPath, 'stage');
    const stagedAppPath = path.join(stagePath, productName + '.app');
    const imagePath = path.join(scratchPath, artifactName);
    const blockmapPath = imagePath + '.blockmap';
    const mountPath = path.join(scratchPath, 'mount');
    const metadataTempPath = path.join(scratchPath, 'latest-mac.yml');
    const blockmapOutputPath = artifactPath + '.blockmap';
    const useDiskutil = supportsDiskutilImageCreate();

    try {
        fs.mkdirSync(stagePath);
        runCaptured('ditto', ['--rsrc', '--extattr', '--acl', appPath, stagedAppPath]);
        fs.symlinkSync('/Applications', path.join(stagePath, 'Applications'));

        createDiskImage(stagePath, imagePath, useDiskutil);
        verifyDiskImage(imagePath, mountPath, scratchPath, useDiskutil);
        await executeAppBuilderAsJson(['blockmap', '--input', imagePath, '--output', blockmapPath]);

        const digest = await sha512(imagePath);
        const size = fs.statSync(imagePath).size;
        const metadata = updateMacMetadata(fs.readFileSync(metadataPath, 'utf8'), digest, size);
        fs.writeFileSync(metadataTempPath, metadata);

        fs.renameSync(imagePath, artifactPath);
        fs.renameSync(blockmapPath, blockmapOutputPath);
        fs.renameSync(metadataTempPath, metadataPath);

        console.log('Created and verified ' + artifactPath + ' (' + size + ' bytes, ' + arch + ').');
    } finally {
        fs.rmSync(scratchPath, { recursive: true, force: true });
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
