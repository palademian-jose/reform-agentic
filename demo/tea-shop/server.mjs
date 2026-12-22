// The small shop that Reform repairs in its demo.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const publicDir = fileURLToPath(new URL("./public", import.meta.url));
const pages = { "/": "index.html", "/checkout": "checkout.html" };
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const products = [
  { id: "jasmine", name: "Jasmine pearl", note: "Green tea rolled by hand with jasmine buds", price: 240 },
  { id: "assam", name: "Smoked Assam", note: "Dark and malty, good with milk", price: 180 },
  { id: "oolong", name: "Mountain oolong", note: "Roasted twice, tastes of toasted nuts", price: 320 },
];

function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");

  if (request.method === "GET" && pathname === "/api/products") {
    sendJson(response, 200, products);
    return;
  }

  if (request.method === "POST" && pathname === "/api/orders") {
    let body = "";
    for await (const chunk of request) body += chunk;
    const order = JSON.parse(body || "{}");
    if (!order.name || !order.address) {
      sendJson(response, 400, { error: "Name and address are needed." });
      return;
    }
    sendJson(response, 201, { id: "T-1042" });
    return;
  }

  const file = path.join(publicDir, pages[pathname] ?? path.normalize(pathname));
  if (request.method === "GET" && file.startsWith(publicDir)) {
    try {
      const content = await readFile(file);
      response.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream", "Cache-Control": "no-store" });
      response.end(content);
      return;
    } catch {
      // Falls through to 404.
    }
  }
  sendJson(response, 404, { error: "Not found" });
});

server.listen(Number(process.env.PORT ?? 3000), "127.0.0.1", () => {
  console.log(`Tea shop on http://127.0.0.1:${server.address().port}`);
});
