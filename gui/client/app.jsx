import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

function Monitor() {
  const [agents, setAgents] = useState([]);
  const [connected, setConnected] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function refresh() {
      try {
        const response = await fetch('/api/agents', { signal: controller.signal });
        if (!response.ok) throw new Error();
        setAgents(await response.json());
        setConnected(true);
      } catch {
        if (!controller.signal.aborted) setConnected(false);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 500);
      }
    }
    refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);
  return <section><header><span>Devteam</span><h1>Agent monitor</h1></header>
    {connected !== true && <p role="status">{connected === null ? 'Connecting…' : 'Disconnected from the CLI'}</p>}
    <ul>{agents.map(agent => {
      const status = !connected ? 'Unknown' : agent.running ? 'Running' : 'Idle';
      return <li key={agent.name}><strong>{agent.name}</strong>{agent.requests != null && <small>{agent.requests} requests · {agent.tokens.toLocaleString()} tokens · {(agent.toolBytes / 1024).toFixed(1)} KiB tool output</small>}<span className={'status ' + status.toLowerCase()}>{status}</span></li>;
    })}</ul></section>;
}
createRoot(document.getElementById('root')).render(<Monitor />);
