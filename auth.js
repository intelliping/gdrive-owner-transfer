const fs = require('fs');
const { google } = require('googleapis');
const open = require('open');
const readline = require('readline');

/**
 * Create an OAuth2 client with the given credentials.
 * @param {string} credentialsPath Path to the credentials file.
 * @param {string} [tokenPath] Optional path to persistent token file.
 * @param {boolean} [saveToken] Whether to persist the token.
 * @return {Promise<google.auth.OAuth2>} An authorized OAuth2 client.
 */
async function authorize(credentialsPath, tokenPath = null, saveToken = true) {
    let content;
    try {
        content = fs.readFileSync(credentialsPath);
    } catch (err) {
        throw new Error(`Error loading client secret file: ${err.message}`);
    }

    const credentials = JSON.parse(content);
    const keys = credentials.installed || credentials.web;

    if (!keys) {
        throw new Error("Invalid credentials file. Must contain 'installed' or 'web' keys.");
    }

    const { client_secret, client_id, redirect_uris, project_id } = keys;
    const oAuth2Client = new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);

    // Priority 1: user-provided tokenPath
    // Priority 2: project-indexed tokenPath in secret/
    const finalTokenPath = tokenPath || (project_id ? `secret/${project_id}.token.json` : null);

    if (saveToken && finalTokenPath && fs.existsSync(finalTokenPath)) {
        try {
            const tokenContent = fs.readFileSync(finalTokenPath);
            const tokens = JSON.parse(tokenContent);
            oAuth2Client.setCredentials(tokens);
            console.log(`Using persistent token from: ${finalTokenPath}`);
            return oAuth2Client;
        } catch (e) {
            console.warn(`Persistent token at ${finalTokenPath} is invalid. Re-authenticating...`);
        }
    }

    const authUrl = oAuth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: ['https://www.googleapis.com/auth/drive'],
        prompt: 'consent'
    });

    console.log('Authorize this app by visiting this url:', authUrl);
    try {
        await open(authUrl);
    } catch (e) {
        console.log('Could not open browser automatically. Please copy the URL above.');
    }

    const code = await new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });
        rl.question('Enter the code from that page here: ', (code) => {
            rl.close();
            resolve(code);
        });
    });

    const { tokens } = await oAuth2Client.getToken(code);
    oAuth2Client.setCredentials(tokens);

    if (saveToken && finalTokenPath) {
        try {
            fs.writeFileSync(finalTokenPath, JSON.stringify(tokens, null, 2));
            console.log(`Token saved to: ${finalTokenPath}`);
        } catch (err) {
            console.warn(`Could not save token to ${finalTokenPath}:`, err.message);
        }
    }

    console.log('Authentication successful.');
    return oAuth2Client;
}

module.exports = { authorize };
