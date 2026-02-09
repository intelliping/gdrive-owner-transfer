#!/usr/bin/env node
const { authorize } = require('./auth');
const { google } = require('googleapis');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const pLimit = require('p-limit');

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Helper to execute a Drive API call with basic retry for rate limits (429 only).
 */
async function executeWithRetry(apiCall, context = 'API') {
    let retries = 0;
    const maxRetries = 5;
    while (retries < maxRetries) {
        try {
            return await apiCall();
        } catch (err) {
            if (err.code === 429 && retries < maxRetries - 1) {
                retries++;
                const wait = Math.pow(2, retries) * 1000 + Math.random() * 1000;
                console.warn(`  [${context}] Rate limit hit. Retrying in ${Math.round(wait)}ms...`);
                await sleep(wait);
                continue;
            }
            throw err;
        }
    }
}

/**
 * PHASE 1: Sequential Discovery
 * Builds a flat list of all items to be processed.
 */
async function discoverItems(drive, folderId, queryOverride = null) {
    const items = [];
    let pageToken = null;
    let pageNum = 0;
    const query = queryOverride || `'${folderId}' in parents and trashed = false`;

    do {
        pageNum++;
        try {
            const res = await executeWithRetry(
                () => drive.files.list({
                    q: query,
                    fields: 'nextPageToken, files(id, name, mimeType, capabilities, parents, shortcutDetails)',
                    pageToken: pageToken,
                    pageSize: 1000,
                }),
                `Discover:${folderId || 'Root'}`
            );

            const files = res.data.files || [];
            pageToken = res.data.nextPageToken;

            for (const file of files) {
                items.push(file);
                if (file.mimeType === 'application/vnd.google-apps.folder') {
                    console.log(`  -> Discovered folder: ${file.name} (crawling...)`);
                    const subItems = await discoverItems(drive, file.id);
                    items.push(...subItems);
                } else if (file.mimeType === 'application/vnd.google-apps.shortcut' && file.shortcutDetails && file.shortcutDetails.targetMimeType === 'application/vnd.google-apps.folder') {
                    console.log(`  -> Discovered shortcut folder: ${file.name} (crawling target...)`);
                    const subItems = await discoverItems(drive, file.shortcutDetails.targetId);
                    items.push(...subItems);
                }
            }
        } catch (err) {
            console.error(`Error during discovery in ${folderId}:`, err.message);
            pageToken = null;
        }
    } while (pageToken);

    return items;
}

/**
 * PHASE 2: Concurrent Processing
 */
async function processQueue(items, action, concurrency) {
    const limit = pLimit(concurrency);
    let completed = 0;
    const total = items.length;

    console.log(`Starting processing of ${total} items with concurrency ${concurrency}...`);

    const tasks = items.map(item => limit(async () => {
        try {
            await action(item);
        } catch (err) {
            console.error(`  -> [${item.name}] Failed: ${err.message}`);
        } finally {
            completed++;
            if (completed % 10 === 0 || completed === total) {
                console.log(`Progress: ${completed}/${total} items processed.`);
            }
        }
    }));

    await Promise.all(tasks);
}

async function initiateTransfer(argv) {
    const { folder, to, credentials, concurrency } = argv;
    console.log(`Initiating transfer to ${to}...`);

    try {
        const authClient = await authorize(credentials, argv.token, argv.saveToken);
        const drive = google.drive({ version: 'v3', auth: authClient });

        // 1. Discovery
        console.log('Phase 1: Discovering all files and folders...');
        let allItems = [];
        if (folder) {
            // Fetch root file details to handle shortcuts
            const rootRes = await executeWithRetry(
                () => drive.files.get({ fileId: folder, fields: 'id, name, mimeType, shortcutDetails' }),
                'GetRoot'
            );
            const rootFile = rootRes.data;

            // Apply to the root folder itself first
            await applyPendingOwner(drive, { id: folder, name: rootFile.name }, to);

            let crawlId = folder;
            if (rootFile.mimeType === 'application/vnd.google-apps.shortcut' && rootFile.shortcutDetails && rootFile.shortcutDetails.targetMimeType === 'application/vnd.google-apps.folder') {
                console.log(`  -> Root is a shortcut. Crawling target folder: ${rootFile.shortcutDetails.targetId}`);
                crawlId = rootFile.shortcutDetails.targetId;
            }
            allItems = await discoverItems(drive, crawlId);
        } else {
            allItems = await discoverItems(drive, 'root');
        }
        console.log(`Discovery complete. Found ${allItems.length} total items.`);

        // 2. Process
        console.log('Phase 2: Applying pending owner permissions...');
        await processQueue(allItems, (item) => applyPendingOwner(drive, item, to), concurrency);

        console.log('Full transfer initiation completed successfully.');
    } catch (err) {
        console.error('Critical error in initiateTransfer:', err);
    }
}

async function applyPendingOwner(drive, item, email) {
    const { id: fileId, name: fileName } = item;
    try {
        const res = await executeWithRetry(
            () => drive.permissions.list({
                fileId: fileId,
                fields: 'permissions(id, emailAddress, role, pendingOwner)',
            }),
            `ListPerm:${fileName}`
        );

        const existingPerm = res.data.permissions.find(
            p => p.emailAddress && p.emailAddress.toLowerCase() === email.toLowerCase()
        );

        if (existingPerm) {
            if (existingPerm.role === 'owner') return; // Already owner
            if (existingPerm.pendingOwner) return; // Already pending

            await executeWithRetry(
                () => drive.permissions.update({
                    fileId: fileId,
                    permissionId: existingPerm.id,
                    resource: { role: 'writer', pendingOwner: true },
                    fields: 'id, pendingOwner'
                }),
                `UpdatePerm:${fileName}`
            );
        } else {
            await executeWithRetry(
                () => drive.permissions.create({
                    fileId: fileId,
                    resource: {
                        role: 'writer',
                        type: 'user',
                        emailAddress: email,
                        pendingOwner: true
                    },
                    moveToNewOwnersRoot: true, // Helper for move-to-root
                    fields: 'id, pendingOwner'
                }),
                `CreatePerm:${fileName}`
            );
        }
    } catch (permErr) {
        // Log skip but don't stop the queue
        if (permErr.code !== 403) {
            console.error(`  -> [${fileName}] Permission error: ${permErr.message}`);
        }
    }
}

async function acceptTransfer(argv) {
    const { credentials, folder, concurrency } = argv;
    console.log(`Accepting ownership transfer...`);

    try {
        const authClient = await authorize(credentials, argv.token, argv.saveToken);
        const drive = google.drive({ version: 'v3', auth: authClient });

        // 1. Discovery
        console.log('Phase 1: Discovering items shared with me...');
        let topLevelItems = [];
        let nestedItems = [];

        if (folder) {
            // Case A: Specific folder provided as root
            const rootRes = await executeWithRetry(
                () => drive.files.get({ fileId: folder, fields: 'id, name, mimeType, capabilities, parents, shortcutDetails' }),
                'GetRoot'
            );
            const rootItem = rootRes.data;
            topLevelItems = [rootItem];

            console.log(`  -> Root folder identified: ${rootItem.name}`);

            let crawlId = folder;
            if (rootItem.mimeType === 'application/vnd.google-apps.shortcut' && rootItem.shortcutDetails && rootItem.shortcutDetails.targetMimeType === 'application/vnd.google-apps.folder') {
                console.log(`  -> Root is a shortcut. Crawling target folder: ${rootItem.shortcutDetails.targetId}`);
                crawlId = rootItem.shortcutDetails.targetId;
            }
            nestedItems = await discoverItems(drive, crawlId);
        } else {
            // Case B: Full drive transfer (items directly in sharedWithMe)
            let pageToken = null;
            do {
                const res = await executeWithRetry(
                    () => drive.files.list({
                        q: "sharedWithMe = true and trashed = false",
                        fields: 'nextPageToken, files(id, name, mimeType, capabilities, parents, shortcutDetails)',
                        pageToken: pageToken,
                        pageSize: 1000
                    }),
                    'ListShared'
                );
                const files = res.data.files || [];
                topLevelItems.push(...files);
                pageToken = res.data.nextPageToken;
            } while (pageToken);

            console.log(`  -> Found ${topLevelItems.length} top-level shared items.`);

            for (const item of topLevelItems) {
                if (item.mimeType === 'application/vnd.google-apps.folder') {
                    console.log(`  -> Crawling shared folder: ${item.name}`);
                    const subItems = await discoverItems(drive, item.id);
                    nestedItems.push(...subItems);
                } else if (item.mimeType === 'application/vnd.google-apps.shortcut' && item.shortcutDetails && item.shortcutDetails.targetMimeType === 'application/vnd.google-apps.folder') {
                    console.log(`  -> Crawling shared shortcut folder: ${item.name}`);
                    const subItems = await discoverItems(drive, item.shortcutDetails.targetId);
                    nestedItems.push(...subItems);
                }
            }
        }

        const rootItems = topLevelItems;
        const allNestedItems = nestedItems;

        console.log(`Discovery complete. Root Items: ${rootItems.length}, Nested Items: ${allNestedItems.length}`);

        // 2. Process Root Items First (Concurrently)
        if (rootItems.length > 0) {
            console.log('Phase 2: Transferring root items to target root...');
            await processQueue(rootItems, (item) => acceptItem(drive, item, true), concurrency);
        }

        // 3. Process the rest (Concurrently)
        if (allNestedItems.length > 0) {
            console.log('Phase 3: Transferring nested folders and files...');
            await processQueue(allNestedItems, (item) => acceptItem(drive, item, false), concurrency);
        }

        console.log('Ownership acceptance complete.');
    } catch (err) {
        console.error('Critical error in acceptTransfer:', err.message);
    }
}

async function acceptItem(drive, item, forceMoveToRoot) {
    const { id: fileId, name: fileName } = item;
    try {
        // We need capabilities to know if we can accept
        const fileRes = await executeWithRetry(
            () => drive.files.get({
                fileId: fileId,
                fields: 'id, name, capabilities, parents'
            }),
            `GetFile:${fileName}`
        );
        const file = fileRes.data;

        if (file.capabilities && file.capabilities.canAcceptOwnership) {
            const permList = await executeWithRetry(
                () => drive.permissions.list({
                    fileId: fileId,
                    fields: 'permissions(id, role, pendingOwner)',
                }),
                `ListPermAccept:${fileName}`
            );
            const myPermission = permList.data.permissions.find(p => p.pendingOwner === true);

            if (myPermission) {
                await executeWithRetry(
                    () => drive.permissions.update({
                        fileId: fileId,
                        permissionId: myPermission.id,
                        transferOwnership: true,
                        moveToNewOwnersRoot: forceMoveToRoot || (!file.parents || file.parents.length === 0),
                        resource: { role: 'owner' }
                    }),
                    `TransferOwn:${fileName}`
                );
            }
        }
    } catch (err) {
        // Silently skip if we can't accept (already owner or something else)
    }
}

async function listFolderContent(argv) {
    const { folder, credentials } = argv;
    console.log(`Listing contents of folder: ${folder}`);

    try {
        const authClient = await authorize(credentials, argv.token, argv.saveToken);
        const drive = google.drive({ version: 'v3', auth: authClient });

        let pageToken = null;
        do {
            const res = await drive.files.list({
                q: `'${folder}' in parents`,
                fields: 'nextPageToken, files(id, name, mimeType, owners, trashed, permissions)',
                pageToken: pageToken,
                pageSize: 1000
            });

            const files = res.data.files || [];
            pageToken = res.data.nextPageToken;

            for (const file of files) {
                const ownerString = file.owners ? file.owners.map(o => o.emailAddress).join(', ') : 'Unknown';
                const pendingOwners = (file.permissions || [])
                    .filter(p => p.pendingOwner)
                    .map(p => p.emailAddress)
                    .join(', ');
                const pendingString = pendingOwners ? ` [PENDING: ${pendingOwners}]` : '';

                console.log(`[${file.trashed ? 'TRASHED' : 'ACTIVE'}] ${file.name} (ID: ${file.id})${pendingString} - Owner: ${ownerString}`);
            }
        } while (pageToken);

    } catch (err) {
        console.error('Error listing folder:', err.message);
    }
}

yargs(hideBin(process.argv))
    .command('initiate', 'Initiate ownership transfer', (yargs) => {
        return yargs
            .option('folder', { describe: 'Source Folder ID', type: 'string' })
            .option('to', { describe: 'Target Email', type: 'string', demandOption: true })
            .option('credentials', { describe: 'Path to credentials.json', type: 'string', demandOption: true })
            .option('concurrency', { describe: 'Parallel tasks', type: 'number', default: 10 })
            .option('token', { describe: 'Path to store/load OAuth token', type: 'string' })
            .option('save-token', { describe: 'Whether to persist the token', type: 'boolean', default: true });
    }, initiateTransfer)
    .command('accept', 'Accept ownership transfer', (yargs) => {
        return yargs
            .option('credentials', { describe: 'Path to credentials.json', type: 'string', demandOption: true })
            .option('folder', { describe: 'Folder ID to accept', type: 'string' })
            .option('concurrency', { describe: 'Parallel tasks', type: 'number', default: 10 })
            .option('token', { describe: 'Path to store/load OAuth token', type: 'string' })
            .option('save-token', { describe: 'Whether to persist the token', type: 'boolean', default: true });
    }, acceptTransfer)
    .command('list', 'List contents of a folder', (yargs) => {
        return yargs
            .option('folder', { describe: 'Folder ID', type: 'string', demandOption: true })
            .option('credentials', { describe: 'Path to credentials.json', type: 'string', demandOption: true })
            .option('token', { describe: 'Path to store/load OAuth token', type: 'string' })
            .option('save-token', { describe: 'Whether to persist the token', type: 'boolean', default: true });
    }, listFolderContent)
    .demandCommand(1)
    .help()
    .argv;
