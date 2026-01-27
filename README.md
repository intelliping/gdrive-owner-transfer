# Google Drive Ownership Transfer Tool

A Node.js command-line tool to automate the "Handshake" process required to transfer file ownership between two personal Google Drive accounts (@gmail.com).

## Overview

Transferring ownership between consumer Google accounts requires a two-step process:
1.  **Initiate**: The source account marks files as `pendingOwner`.
2.  **Accept**: The destination account accepts the ownership and moves the file to their "My Drive".

This tool automates these steps recursively for folders and all their contents.

## Features

-   **Recursive Logic**: Crawls through nested folders and files.
-   **Handshake Automation**: Handles the `pendingOwner` status correctly for personal accounts.
-   **Hierarchy Preservation**: Moves only the top-level folder to the destination root, keeping children inside their original structure.
-   **Security**: Uses OAuth2 "Desktop App" flow; tokens are kept in memory and never saved to disk.

## Prerequisites

-   **Node.js** (v16.x or higher)
-   **Google Cloud Project**

## Google Auth Platform Configuration

Follow these up-to-date steps to create your credentials:

### Step 1: Accessing the Google Auth Platform
1.  Log into the [Google Cloud Console](https://console.cloud.google.com/).
2.  In the search bar at the top, type **"Google Auth Platform"** and select it.
3.  **Note**: If you haven't created a project yet, click the project dropdown at the top and select "New Project". Name it (e.g., "Drive Handshake").

### Step 2: Branding & Data Access
The new UI separates these into tabs:

-   **Branding**:
    *   Click **Get Started** or **Edit App**.
    *   Enter an **App Name** (e.g., "Drive Transfer Tool").
    *   Select your email for the **User support email** and **Developer contact info**.
-   **Audience**:
    *   Set the **User Type** to **External**.
    *   **Crucial**: Scroll down to **Test Users** and click **+ Add Users**. Add both your **Source Account** email and your **Destination Account** email.
-   **Data Access (Scopes)**:
    *   Click **Add or Remove Scopes**.
    *   Manually paste `https://www.googleapis.com/auth/drive` into the "Manually add scopes" field or search for "Drive API" and check the box for full Drive access.
    *   Click **Update** and then **Save**.

### Step 3: Create the Client Credential
1.  On the left sidebar of the Google Auth Platform, click **Clients**.
2.  Click **+ Create Client**.
3.  From the **Application Type** dropdown, select **Desktop App**.
4.  Name it "Handshake Client" and click **Create**.
5.  A dialog will appear with your Client ID and Secret. Click **Download JSON**. This is the file you will pass to the `--credentials` flag.

## Setup

1.  Clone the repository:
    ```bash
    git clone https://github.com/intelliping/gdrive-owner-transfer.git
    cd gdrive-owner-transfer
    ```
2.  Install dependencies:
    ```bash
    npm install
    ```

## Usage

### Step 1: Initiate Transfer (Source Account)

Run this while logged into the account that currently owns the files.

```bash
node transfer.js initiate \
  --folder <SOURCE_FOLDER_ID> \
  --to <TARGET_EMAIL> \
  --credentials secret/client_secret_xxxx.json
```

-   **`folder`**: (Optional) The ID of the folder you want to transfer. **Omit to transfer your entire drive.**
-   **`to`**: The email address of the destination (@gmail.com) account.
-   **`credentials`**: Path to your downloaded client secret JSON.
-   **`token`**: (Optional) Path to store/load the OAuth token. **Defaults to `secret/<project_id>.token.json`.**
-   **`save-token`**: (Optional) Whether to persist the token to disk. **Defaults to `true`. Use `--no-save-token` to disable.**
-   **`concurrency`**: (Optional) Number of parallel requests (default: 10).

### Step 2: Accept Transfer (Destination Account)

Run this while logged into the account receiving the files.

```bash
node transfer.js accept \
  --folder <SOURCE_FOLDER_ID> \
  --credentials secret/client_secret_xxxx.json
```

-   **`folder`**: (Recommended) Provide the same Folder ID to target it specifically.
-   **`credentials`**: Path to the same client secret JSON (authorized by the destination user).
-   **`token`**: (Optional) Path to store/load the OAuth token. **Defaults to `secret/<project_id>.token.json`.**
-   **`save-token`**: (Optional) Whether to persist the token to disk. **Defaults to `true`. Use `--no-save-token` to disable.**
-   **`concurrency`**: (Optional) Number of parallel requests (default: 10).

## Troubleshooting

-   **"localhost refused to connect" during authorization**: This is **expected behavior**. After you authorize the app in your browser, Google redirects you to `http://localhost` which shows an error page. **Don't worry!** The authorization code is still in your browser's URL bar. Look for the `code=` parameter in the URL (e.g., `http://localhost/?code=4/0ASc3gC...&scope=...`). Copy the code value (everything between `code=` and `&scope`) and paste it into the terminal.
-   **Rate Limits**: Google Drive API has limits; the tool includes automatic delays between requests.
-   **"Owner cannot be removed"**: This warning usually occurs if a file is already owned by the destination account or is in a partially transferred state.
-   **Shortcuts**: Google Drive shortcuts (`application/vnd.google-apps.shortcut`) cannot have their ownership transferred. The tool will skip these and log a warning.
-   **Token Persistence**: By default, the tool saves your login session to the `secret/` folder. This allows you to run multiple transfers without logging in every time. You can disable this with `--no-save-token`.

## License

ISC
