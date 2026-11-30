# onefish-component-web-search

联网搜索 MCP：`web_search`（DuckDuckGo HTML 端点）+ `web_fetch`（网页转纯文本）。无 API key，Node >= 22。

```powershell
npm install
npm run setup   # 注册进 DSH profile，重启 DSH 生效
```

工具：
- `web_search(query, limit=5)`：搜索，返回标题/链接/摘要；
- `web_fetch(url, maxChars=8000)`：抓网页正文。
