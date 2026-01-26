const fs = require('fs');
const { google } = require('googleapis');
const open = require('open');
const readline = require('readline');

/**
 * Create an OAuth2 client with the given credentials, and then execute the
 * given callback function.
 * @param {string} credentialsPath Path to the credentials file.
 * @return {Promise<google.auth.OAuth2>} An authorized OAuth2 client.
 */
async function authorize(credentialsPath) {
    let content;
    try {
        content = fs.readFileSync(credentialsPath);
    } catch (err) {
        throw new Error(`Error loading client secret file: ${err.message}`);
    }

    const credentials = JSON.parse(content);
    // strict check for installed or web
    const keys = credentials.installed || credentials.web;

    if (!keys) {
        throw new Error("Invalid credentials file. Must contain 'installed' or 'web' keys.");
    }

    const { client_secret, client_id, redirect_uris } = keys;
    const oAuth2Client = new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);

    const authUrl = oAuth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: ['https://www.googleapis.com/auth/drive'],
    });

    console.log('Authorize this app by visiting this url:', authUrl);
    // Attempt to open the URL in the default browser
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
    console.log('Authentication successful.');
    return oAuth2Client;
}

module.exports = { authorize };
