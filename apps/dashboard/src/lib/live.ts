import { onScopeDispose, ref, watch, type Ref } from 'vue';
type Listener = (data: any) => void;
const listeners = new Map<string, Set<Listener>>();
let socket: WebSocket | null = null,
  wait = 1000;
/** False while disconnected. Screens poll faster then, so they stay correct without live updates. */
export const connected = ref(false);
function open() {
  if (socket || !listeners.size) return;
  const ws = (socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/v1/ws`));
  ws.onopen = () => {
    connected.value = true;
    wait = 1000;
    for (const channel of listeners.keys()) ws.send(JSON.stringify({ action: 'subscribe', channel }));
  };
  ws.onmessage = (m) => {
    const e = JSON.parse(m.data);
    if (e.channel) listeners.get(e.channel)?.forEach((l) => l(e.data));
  };
  ws.onclose = () => {
    socket = null;
    connected.value = false;
    setTimeout(open, wait);
    wait = Math.min(wait * 2, 30000);
  };
}
const send = (action: string, channel: string) => {
  if (socket?.readyState === 1) socket.send(JSON.stringify({ action, channel }));
};
export function useLive(channel: Ref<string | null>, fn: Listener) {
  const drop = (c: string) => {
    const s = listeners.get(c);
    s?.delete(fn);
    if (s && !s.size) {
      listeners.delete(c);
      send('unsubscribe', c);
    }
  };
  watch(
    channel,
    (c, old) => {
      if (old) drop(old);
      if (!c) return;
      if (!listeners.has(c)) {
        listeners.set(c, new Set());
        send('subscribe', c);
      }
      listeners.get(c)!.add(fn);
      open();
    },
    { immediate: true },
  );
  onScopeDispose(() => {
    if (channel.value) drop(channel.value);
  });
}
