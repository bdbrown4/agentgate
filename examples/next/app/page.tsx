import { agentNotice } from '@bdbrown4/agentgate';
import { gateway } from '../agentgate.config';

export default function Home() {
  return (
    <main style={{ fontFamily: 'system-ui', padding: 40 }}>
      <h1>Next Todo</h1>
      <p>This app is also an agent gateway. Try:</p>
      <ul>
        <li><a href="/agent/agents">/agent/agents</a></li>
        <li><a href="/agent/agents.md">/agent/agents.md</a></li>
        <li><a href="/agent/llms.txt">/agent/llms.txt</a></li>
        <li><a href="/agent/.well-known/ai-catalog.json">/agent/.well-known/ai-catalog.json</a></li>
        <li><a href="/agent/.well-known/agent-card.json">/agent/.well-known/agent-card.json</a></li>
        <li><a href="/agent/webmcp.js">/agent/webmcp.js</a></li>
      </ul>
      {/* Server-rendered discovery notice: links only what the gateway serves. */}
      <div dangerouslySetInnerHTML={{ __html: agentNotice(gateway) }} />
    </main>
  );
}
