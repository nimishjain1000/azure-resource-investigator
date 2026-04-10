# Azure Resource Investigator — MCP Server

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that lets AI assistants (GitHub Copilot, Claude, etc.) query your Azure subscriptions, resource groups, and resources using the Azure CLI.

Built specifically for **Windows compatibility** — avoids JMESPath `--query` flags that break in `cmd.exe`.

## Prerequisites

- **Node.js** ≥ 18
- **Azure CLI** (`az`) installed and in your system PATH
- Logged in to Azure: `az login`

## Setup

```bash
cd azure-resource-investigator
npm install
```

## Usage in VS Code (GitHub Copilot)

1. Ensure the file `.vscode/mcp.json` exists in your workspace root with this content:

```jsonc
{
  "servers": {
    "azure-resource-investigator": {
      "type": "stdio",
      "command": "node",
      "args": [
        "${workspaceFolder}/azure-resource-investigator/server.js"
      ],
      "cwd": "${workspaceFolder}/azure-resource-investigator"
    }
  }
}
```

2. **Reload the VS Code window** (`Ctrl+Shift+P` → "Developer: Reload Window") to pick up the MCP server.

3. In Copilot Chat, you can now ask questions like:
   - *"List my Azure subscriptions"*
   - *"Show resource groups in my subscription"*
   - *"List resources in rg-myapp"*
   - *"Get the health status of my web app"*

## Available Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `list_subscriptions` | List all Azure subscriptions you have access to | — |
| `list_resource_groups` | List resource groups in a subscription | `subscription` |
| `list_resources` | List all resources in a resource group (grouped by type) | `subscription`, `resourceGroup` |
| `get_resource_status` | Get detailed properties of a specific resource | `subscription`, `resourceGroup`, `resourceName` |
| `get_resource_health` | Check health/availability of a resource (App Service, SQL, Storage) | `subscription`, `resourceGroup`, `resourceName` |
| `get_resource_group_cost` | Cost summary for a resource group (last 30 days) | `subscription`, `resourceGroup` |

## Testing from the Terminal

You can verify the server works by piping JSON-RPC messages:

```powershell
$init = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0.0"}}}'
$call = '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
($init + "`n" + $call) | node server.js 2>$null
```

## Troubleshooting

- **Server not appearing in Copilot Chat** — Reload the VS Code window after editing `mcp.json`.
- **`az` command not found** — Ensure Azure CLI is installed and `az --version` works in your terminal.
- **Authentication errors** — Run `az login` and select the correct subscription with `az account set -s <name>`.
- **Cost tool returns no data** — Requires the *Cost Management Reader* role on the subscription.
