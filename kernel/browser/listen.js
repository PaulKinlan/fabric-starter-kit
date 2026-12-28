// The kernel puts this in every page of the app. fabric.listen(topic, heard, opened) calls heard(data) for what the app tells that topic,
// and opened() each time the connection opens, since what was told before that is missed. It gives back a function that stops it.
{
  const address = new URL("_fabric/listen", document.baseURI),
    listeners = new Set();
  address.protocol = address.protocol.replace("http", "ws");
  let socket,
    timer,
    beat,
    wait = 1000;
  const close = () => {
    clearTimeout(timer);
    clearInterval(beat);
    const had = socket;
    socket = null;
    had?.close();
  };
  const open = () => {
    close();
    if (!listeners.size) return;
    address.search = new URLSearchParams([...new Set([...listeners].map(({ topic }) => topic))].map((topic) => ["topic", topic]));
    const mine = (socket = new WebSocket(address));
    let unanswered = false;
    mine.onopen = () => {
      wait = 1000;
      // A connection can die without a word, for example when a laptop sleeps. So each question needs an answer before the next one.
      beat = setInterval(() => {
        if (unanswered) return open();
        unanswered = true;
        mine.send("ping");
      }, 45_000);
      for (const { opened } of [...listeners]) opened?.();
    };
    mine.onmessage = ({ data }) => {
      unanswered = false;
      if (data === "pong" || socket !== mine) return;
      const [about, value] = JSON.parse(data);
      for (const { topic, heard } of [...listeners]) if (topic === about) heard(value);
    };
    // Not all at the same moment, since a deploy closes everyone's.
    mine.onclose = () => {
      if (socket !== mine) return;
      clearInterval(beat);
      timer = setTimeout(open, wait * (0.5 + Math.random()));
      wait = Math.min(wait * 2, 60_000);
    };
  };
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(open);
  }; // Once for all that a page asks for together.
  window.fabric = {
    listen(topic, heard, opened) {
      if (!/^[\w.:-]{1,64}$/.test(topic)) throw new Error("A topic is up to 64 letters, digits and . : _ -");
      const one = { topic: String(topic), heard, opened };
      listeners.add(one);
      soon();
      return () => {
        listeners.delete(one);
        soon();
      };
    },
  };
  // A page with an open connection can't be kept for the back button.
  addEventListener("pagehide", close);
  addEventListener("pageshow", ({ persisted }) => {
    if (persisted) open();
  });
}
