import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const withInstalledClient = async (
  options: {
    name: string;
    transport: ConstructorParameters<typeof StdioClientTransport>[0];
  },
  use: (client: Client) => Promise<void>
) => {
  const client = new Client({ name: options.name, version: "0.0.0" });
  try {
    await client.connect(new StdioClientTransport(options.transport));
    await use(client);
  } finally {
    await client.close();
  }
};
