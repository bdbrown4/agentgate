export default function Home() {
  return (
    <main style={{ fontFamily: 'system-ui', padding: 40 }}>
      <h1>Next Todo</h1>
      <p>This app is also an agent gateway. Try:</p>
      <ul>
        <li><a href="/agent/llms.txt">/agent/llms.txt</a></li>
        <li><a href="/agent/.well-known/ai-catalog.json">/agent/.well-known/ai-catalog.json</a></li>
        <li><a href="/agent/.well-known/agent-card.json">/agent/.well-known/agent-card.json</a></li>
        <li><a href="/agent/webmcp.js">/agent/webmcp.js</a></li>
      </ul>
    </main>
  );
}
