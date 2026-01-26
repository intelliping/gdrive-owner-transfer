#!/usr/bin/env node
const { authorize } = require('./auth');
const { google } = require('googleapis');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const pLimit = require('p-limit');

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function initiateTransfer(argv) {
    const { folder, to, credentials, concurrency } = argv;
    console.log(`Starting Initiate Mode...`);
    console.log(`Target Folder: ${folder || 'Entire Drive (root)'}`);
    console.log(`Target Email: ${to}`);
    console.log(`Concurrency: ${concurrency}`);

    try {
        const authClient = await authorize(credentials);
        const drive = google.drive({ version: 'v3', auth: authClient });
        const limit = pLimit(concurrency);

        if (folder) {
            // Process a specific folder
            console.log(`Processing root folder: ${folder}`);
            await applyPendingOwner(drive, folder, to);
            await processFolder(drive, folder, to, limit);
        } else {
            // Process entire drive root
            console.log(`Processing entire My Drive root...`);
            await processFolder(drive, 'root', to, limit);
        }

        console.log('Initiate transfer completed successfully.');
    } catch (err) {
        console.error('Error during initiate transfer:', err);
    }
}

async function applyPendingOwner(drive, fileId, email, fileName = 'Unknown') {
    try {
        // Check if the destination email already has permission
        const permRes = await drive.permissions.list({
            fileId: fileId,
            fields: 'permissions(id, emailAddress, role, pendingOwner)',
        });

        const existingPerm = permRes.data.permissions.find(
            p => p.emailAddress && p.emailAddress.toLowerCase() === email.toLowerCase()
        );

        if (existingPerm) {
            if (existingPerm.pendingOwner) {
                console.log(`  -> [${fileName}] Already pending owner.`);
            } else {
                console.log(`  -> [${fileName}] Updating existing permission to add pendingOwner.`);
                const updateRes = await drive.permissions.update({
                    fileId: fileId,
                    permissionId: existingPerm.id,
                    resource: {
                        role: 'writer',
                        pendingOwner: true
                    },
                    fields: 'id, role, pendingOwner'
                });
                if (updateRes.data.pendingOwner) {
                    console.log(`  -> [${fileName}] pendingOwner permission updated successfully.`);
                } else {
                    console.warn(`  -> [${fileName}] WARNING: API returned pendingOwner=false after update.`);
                }
            }
        } else {
            // Create new permission
            const createRes = await drive.permissions.create({
                fileId: fileId,
                resource: {
                    role: 'writer',
                    type: 'user',
                    emailAddress: email,
                    pendingOwner: true
                },
                moveToNewOwnersRoot: true,
                fields: 'id, role, pendingOwner'
            });
            if (createRes.data.pendingOwner) {
                console.log(`  -> [${fileName}] pendingOwner permission added successfully.`);
            } else {
                console.warn(`  -> [${fileName}] API ignored pendingOwner on create. Retrying with update...`);
                const retryRes = await drive.permissions.update({
                    fileId: fileId,
                    permissionId: createRes.data.id,
                    resource: {
                        role: 'writer',
                        pendingOwner: true
                    },
                    fields: 'id, role, pendingOwner'
                });
                if (retryRes.data.pendingOwner) {
                    console.log(`  -> [${fileName}] Force update successful. pendingOwner is now true.`);
                } else {
                    console.error(`  -> [${fileName}] ERROR: Force update failed. pendingOwner is still false.`);
                }
            }
        }
    } catch (permErr) {
        console.error(`  -> [${fileName}] Failed to list/update permission:`, permErr.message);
    }
}

async function processFolder(drive, folderId, email, limit) {
    // 1. Process files in the current folder
    let pageToken = null;
    let totalProcessed = 0;
    let pageNum = 0;

    do {
        pageNum++;
        try {
            const res = await drive.files.list({
                q: `'${folderId}' in parents and trashed = false`,
                fields: 'nextPageToken, files(id, name, mimeType)',
                pageToken: pageToken,
                pageSize: 100,
            });

            const files = res.data.files;
            pageToken = res.data.nextPageToken;
            totalProcessed += files.length;

            console.log(`[Folder ${folderId}] Page ${pageNum}: ${files.length} items${pageToken ? ' (more pages...)' : ' (last page)'}`);

            if (files.length) {
                const tasks = files.map(file => limit(async () => {
                    console.log(`Processing child: ${file.name} (${file.id})`);

                    // Try to apply permission (don't let errors stop recursion)
                    try {
                        await applyPendingOwner(drive, file.id, email, file.name);
                    } catch (permErr) {
                        console.error(`  -> [${file.name}] Permission error: ${permErr.message}`);
                    }

                    // ALWAYS recurse into subfolders, even if permission failed
                    if (file.mimeType === 'application/vnd.google-apps.folder') {
                        console.log(`  -> Entering subfolder: ${file.name}`);
                        await processFolder(drive, file.id, email, limit);
                    }

                    // Small delay to prevent bursting
                    await sleep(100);
                }));
                await Promise.all(tasks);
            }
        } catch (err) {
            console.error(`Error listing folder ${folderId}:`, err.message);
            pageToken = null; // stop this folder loop
        }
    } while (pageToken);

    if (totalProcessed > 0) {
        console.log(`  -> Folder ${folderId}: processed ${totalProcessed} items.`);
    }
}

async function acceptTransfer(argv) {
    const { credentials, folder, concurrency } = argv;
    console.log(`Starting Accept Mode...`);
    console.log(`Concurrency: ${concurrency}`);

    try {
        const authClient = await authorize(credentials);
        const drive = google.drive({ version: 'v3', auth: authClient });
        const limit = pLimit(concurrency);

        if (folder) {
            console.log(`Targeting specific folder: ${folder}`);
            // Force accept the target folder first
            await acceptItem(drive, folder, 'Target Folder', true);
            // Then crawl its children
            await performAcceptCrawl(drive, folder, limit);
        } else {
            console.log('Searching for all pending transfers...');
            await performAcceptCrawl(drive, null, limit);
        }

        console.log(`Accept transfer mode completed.`);
    } catch (err) {
        console.error('Error during accept transfer:', err);
    }
}

async function acceptItem(drive, fileId, name, forceMoveToRoot = false) {
    try {
        const fileRes = await drive.files.get({
            fileId: fileId,
            fields: 'id, name, capabilities, parents'
        });
        const file = fileRes.data;

        if (file.capabilities && file.capabilities.canAcceptOwnership) {
            console.log(`Accepting ownership for: ${file.name} (${file.id})`);

            // Heuristic for root: no parents OR explicitly forced
            const moveToRoot = forceMoveToRoot || (!file.parents || file.parents.length === 0);

            const permList = await drive.permissions.list({
                fileId: file.id,
                fields: 'permissions(id, role, pendingOwner)',
            });
            const myPermission = permList.data.permissions.find(p => p.pendingOwner === true);

            if (myPermission) {
                await drive.permissions.update({
                    fileId: file.id,
                    permissionId: myPermission.id,
                    transferOwnership: true,
                    moveToNewOwnersRoot: moveToRoot,
                    resource: { role: 'owner' }
                });
                console.log(`  -> Ownership accepted. (Move to root: ${moveToRoot})`);

                // If it was supposed to go to root but didn't (common with personal accounts), 
                // we can try an explicit move if we are now the owner.
                if (moveToRoot) {
                    try {
                        // To move to root, we add 'root' to parents and remove current parents
                        const currentParents = (file.parents || []).join(',');
                        await drive.files.update({
                            fileId: file.id,
                            addParents: 'root',
                            removeParents: currentParents,
                            fields: 'id, parents'
                        });
                        console.log(`  -> Explicitly moved ${file.name} to My Drive root.`);
                    } catch (moveErr) {
                        // Might fail if already there or permission issues, log and continue
                        console.log(`  -> (Optional) Explicit move to root status: ${moveErr.message}`);
                    }
                }
                return true;
            }
        } else {
            // Already owner or no permission to accept
            return false;
        }
    } catch (err) {
        console.error(`  -> [${name}] Error in acceptItem: ${err.message}`);
        return false;
    }
}

async function performAcceptCrawl(drive, folderId, limit) {
    let pageToken = null;
    let totalProcessed = 0;
    let pageNum = 0;
    const query = folderId
        ? `'${folderId}' in parents and trashed = false`
        : "sharedWithMe = true and trashed = false";

    do {
        pageNum++;
        try {
            const res = await drive.files.list({
                q: query,
                fields: 'nextPageToken, files(id, name, capabilities, parents, mimeType)',
                pageToken: pageToken,
                pageSize: 100
            });

            const files = res.data.files;
            pageToken = res.data.nextPageToken;
            totalProcessed += files.length;

            console.log(`[Accept ${folderId || 'sharedWithMe'}] Page ${pageNum}: ${files.length} items${pageToken ? ' (more pages...)' : ' (last page)'}`);

            if (files.length) {
                const tasks = files.map(file => limit(async () => {
                    // 1. Try to accept it (don't let errors stop recursion)
                    try {
                        await acceptItem(drive, file.id, file.name, false);
                    } catch (acceptErr) {
                        console.error(`  -> [${file.name}] Accept error: ${acceptErr.message}`);
                    }

                    // 2. ALWAYS crawl folders, even if accept failed
                    if (file.mimeType === 'application/vnd.google-apps.folder') {
                        console.log(`  -> Entering subfolder: ${file.name}`);
                        await performAcceptCrawl(drive, file.id, limit);
                    }
                    await sleep(100);
                }));
                await Promise.all(tasks);
            }
        } catch (err) {
            console.error(`Error listing files in ${folderId || 'search'}:`, err.message);
            pageToken = null;
        }
    } while (pageToken);
}

yargs(hideBin(process.argv))
    .command('initiate', 'Initiate ownership transfer', (yargs) => {
        return yargs
            .option('folder', {
                describe: 'Source Folder ID (omit to transfer entire drive)',
                type: 'string',
                demandOption: false
            })
            .option('to', {
                describe: 'Target Account Email (the new owner)',
                type: 'string',
                demandOption: true
            })
            .option('credentials', {
                describe: 'Path to credentials.json',
                type: 'string',
                demandOption: true
            })
            .option('concurrency', {
                describe: 'Number of parallel requests',
                type: 'number',
                default: 5
            });
    }, initiateTransfer)
    .command('accept', 'Accept ownership transfer', (yargs) => {
        return yargs
            .option('credentials', {
                describe: 'Path to credentials.json',
                type: 'string',
                demandOption: true
            })
            .option('folder', {
                describe: 'Target Folder ID to accept (and its children)',
                type: 'string'
            })
            .option('concurrency', {
                describe: 'Number of parallel requests',
                type: 'number',
                default: 5
            });
    }, acceptTransfer)
    .demandCommand(1, 'You must run a valid command')
    .help()
    .argv;
