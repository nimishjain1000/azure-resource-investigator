import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// ─── Helper: Run az CLI commands safely (Windows-compatible) ────────────────
// Never use --query with JMESPath — curly braces break on Windows cmd.exe.
// Instead, get full JSON and filter in JavaScript.
async function runAzCommand(args) {
  try {
    const fullArgs = [...args, "-o", "json"];
    const { stdout } = await execFileAsync("az", fullArgs, {
      shell: true,
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (err) {
    const msg = err.stderr || err.message || "Unknown Azure CLI error";
    throw new Error(`az CLI failed: ${msg}`);
  }
}

// ─── Create MCP Server ──────────────────────────────────────────────────────
const server = new McpServer({
  name: "azure-resource-investigator",
  version: "1.0.0",
});

// ─── Tool 1: List Subscriptions ─────────────────────────────────────────────
server.tool(
  "list_subscriptions",
  "List all Azure subscriptions the current user has access to. Returns subscription name, ID, and state.",
  {},
  async () => {
    try {
      const subs = await runAzCommand(["account", "list"]);

      const table = subs.map(s =>
        `${s.isDefault ? "→ " : "  "}${s.name} | ID: ${s.id} | State: ${s.state}`
      ).join("\n");

      return {
        content: [{
          type: "text",
          text: `Found ${subs.length} subscription(s):\n\n${table}\n\n(→ = currently selected)`
        }]
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool 2: List Resource Groups ───────────────────────────────────────────
server.tool(
  "list_resource_groups",
  "List all resource groups in a given Azure subscription. Provide the subscription name or ID.",
  {
    subscription: z.string().describe("Azure subscription name or ID"),
  },
  async ({ subscription }) => {
    try {
      const rgs = await runAzCommand(["group", "list", "--subscription", subscription]);

      if (rgs.length === 0) {
        return { content: [{ type: "text", text: `No resource groups found in subscription "${subscription}".` }] };
      }

      const table = rgs.map(rg =>
        `  ${rg.name} | Location: ${rg.location} | State: ${rg.properties?.provisioningState || "N/A"}`
      ).join("\n");

      return {
        content: [{
          type: "text",
          text: `Found ${rgs.length} resource group(s) in "${subscription}":\n\n${table}`
        }]
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool 3: List Resources in a Resource Group ─────────────────────────────
server.tool(
  "list_resources",
  "List all resources in a specific resource group. Shows resource name, type, location, and provisioning state.",
  {
    subscription: z.string().describe("Azure subscription name or ID"),
    resourceGroup: z.string().describe("Resource group name"),
  },
  async ({ subscription, resourceGroup }) => {
    try {
      const resources = await runAzCommand([
        "resource", "list", "--subscription", subscription, "--resource-group", resourceGroup
      ]);

      if (resources.length === 0) {
        return { content: [{ type: "text", text: `No resources found in resource group "${resourceGroup}".` }] };
      }

      // Group by resource type for readability
      const grouped = {};
      for (const r of resources) {
        if (!grouped[r.type]) grouped[r.type] = [];
        grouped[r.type].push(r);
      }

      let output = `Found ${resources.length} resource(s) in "${resourceGroup}":\n`;
      for (const [type, items] of Object.entries(grouped)) {
        output += `\n## ${type} (${items.length})\n`;
        for (const item of items) {
          output += `  - ${item.name} | Location: ${item.location} | State: ${item.provisioningState}\n`;
        }
      }

      return { content: [{ type: "text", text: output }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool 4: Get Resource Status / Details ──────────────────────────────────
server.tool(
  "get_resource_status",
  "Get detailed status and properties of a specific Azure resource. Provide the resource name and resource group.",
  {
    subscription: z.string().describe("Azure subscription name or ID"),
    resourceGroup: z.string().describe("Resource group name"),
    resourceName: z.string().describe("Name of the resource to investigate"),
  },
  async ({ subscription, resourceGroup, resourceName }) => {
    try {
      const resources = await runAzCommand([
        "resource", "list", "--subscription", subscription,
        "--resource-group", resourceGroup, "--name", resourceName
      ]);

      if (resources.length === 0) {
        return {
          content: [{ type: "text", text: `Resource "${resourceName}" not found in resource group "${resourceGroup}".` }],
          isError: true
        };
      }

      const resource = resources[0];
      const details = await runAzCommand(["resource", "show", "--ids", resource.id]);

      let output = `## Resource: ${details.name}\n\n`;
      output += `| Property | Value |\n|----------|-------|\n`;
      output += `| Type | ${details.type} |\n`;
      output += `| Location | ${details.location} |\n`;
      output += `| Provisioning State | ${details.provisioningState || "N/A"} |\n`;
      output += `| Resource ID | ${details.id} |\n`;
      output += `| Kind | ${details.kind || "N/A"} |\n`;
      output += `| SKU | ${details.sku ? `${details.sku.name} (${details.sku.tier || ""})` : "N/A"} |\n`;

      if (details.tags && Object.keys(details.tags).length > 0) {
        output += `\n### Tags\n`;
        for (const [key, value] of Object.entries(details.tags)) {
          output += `  - ${key}: ${value}\n`;
        }
      }

      if (details.properties) {
        output += `\n### Key Properties\n`;
        const props = details.properties;
        const statusFields = [
          "status", "state", "provisioningState", "publicNetworkAccess",
          "httpsOnly", "enabled", "adminUserEnabled", "endpoint",
          "hostName", "defaultHostName", "fullyQualifiedDomainName",
          "primaryEndpoints", "connectionState", "sslEnforcement",
          "minimumTlsVersion", "availabilityState"
        ];

        for (const field of statusFields) {
          if (props[field] !== undefined) {
            const val = typeof props[field] === "object"
              ? JSON.stringify(props[field], null, 2)
              : props[field];
            output += `  - ${field}: ${val}\n`;
          }
        }
      }

      return { content: [{ type: "text", text: output }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool 5: Get Resource Health ────────────────────────────────────────────
server.tool(
  "get_resource_health",
  "Check the health/availability status of a resource by querying its operational metrics or health endpoint.",
  {
    subscription: z.string().describe("Azure subscription name or ID"),
    resourceGroup: z.string().describe("Resource group name"),
    resourceName: z.string().describe("Name of the resource"),
  },
  async ({ subscription, resourceGroup, resourceName }) => {
    try {
      const resources = await runAzCommand([
        "resource", "list", "--subscription", subscription,
        "--resource-group", resourceGroup, "--name", resourceName
      ]);

      if (resources.length === 0) {
        return {
          content: [{ type: "text", text: `Resource "${resourceName}" not found.` }],
          isError: true
        };
      }

      const resource = resources[0];
      const resourceType = resource.type.toLowerCase();

      let output = `## Health Check: ${resourceName}\n\n`;
      output += `Type: ${resource.type}\n`;
      output += `Location: ${resource.location}\n`;
      output += `Provisioning: ${resource.provisioningState}\n\n`;

      if (resourceType.includes("microsoft.web/sites")) {
        const webapp = await runAzCommand([
          "webapp", "show", "--subscription", subscription,
          "--resource-group", resourceGroup, "--name", resourceName
        ]);
        output += `### App Service Status\n`;
        output += `  - State: ${webapp.state}\n`;
        output += `  - Availability: ${webapp.availabilityState}\n`;
        output += `  - Enabled: ${webapp.enabled}\n`;
        output += `  - HTTPS Only: ${webapp.httpsOnly}\n`;
        output += `  - Usage: ${webapp.usageState}\n`;
        if (webapp.hostNames) output += `  - Host: ${webapp.hostNames.join(", ")}\n`;

      } else if (resourceType.includes("microsoft.sql/servers")) {
        const sql = await runAzCommand([
          "sql", "server", "show", "--subscription", subscription,
          "--resource-group", resourceGroup, "--name", resourceName
        ]);
        output += `### SQL Server Status\n`;
        output += `  - State: ${sql.state}\n`;
        output += `  - FQDN: ${sql.fullyQualifiedDomainName}\n`;
        output += `  - Public Access: ${sql.publicNetworkAccess}\n`;
        output += `  - Min TLS: ${sql.minimalTlsVersion}\n`;

      } else if (resourceType.includes("microsoft.storage/storageaccounts")) {
        const storage = await runAzCommand([
          "storage", "account", "show", "--subscription", subscription,
          "--resource-group", resourceGroup, "--name", resourceName
        ]);
        output += `### Storage Account Status\n`;
        output += `  - Primary Status: ${storage.statusOfPrimary}\n`;
        output += `  - Kind: ${storage.kind}\n`;
        output += `  - SKU: ${storage.sku?.name}\n`;
        output += `  - HTTPS Only: ${storage.enableHttpsTrafficOnly}\n`;
        output += `  - Public Blob Access: ${storage.allowBlobPublicAccess}\n`;
        output += `  - Min TLS: ${storage.minimumTlsVersion}\n`;

      } else {
        output += `### Generic Status\n`;
        output += `  - Provisioning State: ${resource.provisioningState}\n`;
        output += `  - (Use get_resource_status for full property details)\n`;
      }

      return { content: [{ type: "text", text: output }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool 6: Resource Cost Summary ──────────────────────────────────────────
server.tool(
  "get_resource_group_cost",
  "Get the cost summary for a resource group over the last 30 days (requires Cost Management access).",
  {
    subscription: z.string().describe("Azure subscription name or ID"),
    resourceGroup: z.string().describe("Resource group name"),
  },
  async ({ subscription, resourceGroup }) => {
    try {
      const costs = await runAzCommand([
        "consumption", "usage", "list", "--subscription", subscription
      ]);

      const rgCosts = (costs || []).filter(item =>
        item.instanceId && item.instanceId.toLowerCase().includes(resourceGroup.toLowerCase())
      );

      if (rgCosts.length === 0) {
        return {
          content: [{ type: "text", text: `No cost data available for "${resourceGroup}". This may require Cost Management Reader role.` }]
        };
      }

      const byResource = {};
      for (const item of rgCosts) {
        const name = item.instanceName || "unknown";
        if (!byResource[name]) byResource[name] = 0;
        byResource[name] += parseFloat(item.pretaxCost) || 0;
      }

      let output = `## Cost Summary: ${resourceGroup}\n\n`;
      output += `| Resource | Estimated Cost |\n|----------|---------------|\n`;

      let total = 0;
      for (const [name, cost] of Object.entries(byResource).sort((a, b) => b[1] - a[1])) {
        output += `| ${name} | $${cost.toFixed(2)} |\n`;
        total += cost;
      }
      output += `| **TOTAL** | **$${total.toFixed(2)}** |\n`;

      return { content: [{ type: "text", text: output }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Cost query failed: ${err.message}\nNote: Requires 'Cost Management Reader' role on the subscription.` }], isError: true };
    }
  }
);

// ─── Start the server ───────────────────────────────────────────────────────
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Azure Resource Investigator MCP Server running on stdio");
}

main().catch(console.error);
