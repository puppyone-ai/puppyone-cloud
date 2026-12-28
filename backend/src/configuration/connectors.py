from pydantic import BaseModel


class ConnectorsSettings(BaseModel):
    # Notion configuration
    # Method 1: Internal Integration (simple, only requires API Key)
    NOTION_API_KEY: str = (
        ""  # Format: secret_xxx, obtained from https://www.notion.so/my-integrations
    )
    # Method 2: OAuth (suitable for multi-user scenarios)
    # ========== OAuth configuration ==========
    # Unified format: /oauth/{provider}/callback

    # Notion OAuth configuration
    NOTION_CLIENT_ID: str = ""
    NOTION_CLIENT_SECRET: str = ""
    NOTION_REDIRECT_URI: str = "http://localhost:3000/oauth/notion/callback"

    # GitHub OAuth configuration
    GITHUB_CLIENT_ID: str = ""
    GITHUB_CLIENT_SECRET: str = ""
    GITHUB_REDIRECT_URI: str = "http://localhost:3000/oauth/github/callback"

    # Google OAuth configuration (all Google services share the same OAuth Client)
    GOOGLE_CLIENT_ID: str = ""
    GOOGLE_CLIENT_SECRET: str = ""
    GOOGLE_SHEETS_REDIRECT_URI: str = "http://localhost:3000/oauth/google-sheets/callback"
    GMAIL_REDIRECT_URI: str = "http://localhost:3000/oauth/gmail/callback"
    GOOGLE_DRIVE_REDIRECT_URI: str = "http://localhost:3000/oauth/google-drive/callback"
    GOOGLE_CALENDAR_REDIRECT_URI: str = "http://localhost:3000/oauth/google-calendar/callback"
    GOOGLE_DOCS_REDIRECT_URI: str = "http://localhost:3000/oauth/google-docs/callback"
    GOOGLE_SEARCH_CONSOLE_REDIRECT_URI: str = (
        "http://localhost:3000/oauth/google-search-console/callback"
    )

    # Linear OAuth configuration
    LINEAR_CLIENT_ID: str = ""
    LINEAR_CLIENT_SECRET: str = ""
    LINEAR_REDIRECT_URI: str = "http://localhost:3000/oauth/linear/callback"

    # Airtable OAuth configuration
    AIRTABLE_CLIENT_ID: str = ""
    AIRTABLE_CLIENT_SECRET: str = ""
    AIRTABLE_REDIRECT_URI: str = "http://localhost:3000/oauth/airtable/callback"

    # Database provider sensitive config encryption (AES-256-GCM)
    # Base64-encoded string of 32-byte key
    DB_CONNECTOR_ENCRYPTION_KEY: str = ""
    DB_CONNECTOR_ENCRYPTION_KID: str = "k1"
