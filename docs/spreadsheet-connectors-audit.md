# Spreadsheet and imports connector checkpoint

Official public Composio tool inventories were reviewed; examples use documented tool names and mocked schemas/receipts.

| Provider | Verified documented read | Approved write fixture | Scope |
| --- | --- | --- | --- |
| [Google Sheets](https://docs.composio.dev/toolkits/googlesheets) | GOOGLESHEETS_VALUES_GET | GOOGLESHEETS_VALUES_UPDATE | Connected spreadsheet values, bounded cell updates/appends, sheet/workbook creation. OAuth spreadsheet/Drive scope availability controls access. |
| [Microsoft Excel](https://docs.composio.dev/toolkits/excel) | EXCEL_GET_RANGE | EXCEL_UPDATE_RANGE | Connected Graph workbook/worksheet, cell, table reads and bounded range/row changes. Graph workbook APIs need Files.ReadWrite even for reads. Tenant consent and workbook access still apply. |
| [Airtable](https://docs.composio.dev/toolkits/airtable) | AIRTABLE_LIST_RECORDS | AIRTABLE_UPDATE_RECORD | Actual granted bases, schemas and individual records; scoped record edits and comments. No arbitrary cross-base or multiple-record mutation. |
| [Zoho Sheet](https://docs.composio.dev/toolkits/zoho_sheet) | ZOHO_SHEET_GET_CONTENT_OF_CELL | ZOHO_SHEET_SET_CONTENT_TO_CELL | Connected workbook, cell/record reads and selected cell/range/workbook changes. OAuth/workbook permissions still apply. |

Uses the existing private account binding, current provider schema/version review fingerprint, signed exact approval, existing role checks, no automatic retry and bounded input limits. Spreadsheet-specific allowlist excludes destructive clear/delete/replace, raw SQL, generic Graph batches, publication/sharing/permission changes, arbitrary upload URLs, and ambiguous bulk imports. A1 ranges where present on supported edits are bounded to 10,000 cells and reject external workbook/multi-area or open ranges. Standard local formulas can be approved; known external-data/execution functions and external workbook references are blocked. This is a conservative guard rather than a full provider formula parser. Existing provider schema validates actual workbook/row/field formats. File imports, binary transfers, formula recalculation and live provider operations have not been verified. No external data, OAuth or live changes were used.
