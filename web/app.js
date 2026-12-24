const $ = (s) => document.querySelector(s);
let profile = null;
let signingUp = false;
let events = null;

/** Builds DOM with text nodes only, so restaurant data can never become markup. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { "Content-Type": "application/json" },
    body: options.body && JSON.stringify(options.body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message ?? `Request failed (${res.status})`);
  return data;
}

// ---------- auth and profile ----------
const fields = () => $("#profilefields").content.cloneNode(true);

function readProfile(form) {
  const data = new FormData(form);
  return {
    name: data.get("name"), address: data.get("address"), city: data.get("city"), diet: data.get("diet"),
    budget: data.get("budget") ? Number(data.get("budget")) : null, allergens: data.getAll("allergens"),
  };
}

$("#signupfields").append(fields());
$("#switch").onclick = () => {
  signingUp = !signingUp;
  $("#signupfields").hidden = $("#signupfields").disabled = !signingUp;
  $("#authtitle").textContent = signingUp ? "Sign up" : "Log in";
  $("#switch").textContent = signingUp ? "Have an account? Log in" : "New here? Sign up";
  $("#autherror").textContent = "";
};
$("#authform").onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  const credentials = { email: form.email.value, password: form.password.value };
  try {
    const body = signingUp ? { ...credentials, ...readProfile(form) } : credentials;
    const data = await api(signingUp ? "/auth/signup" : "/auth/login", { method: "POST", body });
    form.reset();
    signedIn(data.profile);
  } catch (err) {
    $("#autherror").textContent = err.message;
  }
};

function signedIn(p) {
  profile = p;
  $("#auth").hidden = true;
  $("#app").hidden = false;
  $("#userbar").hidden = false;
  $("#who").textContent = `${p.name} · ${p.city} · ${p.diet}`;
  $("#log").replaceChildren();
  bubble("genie", `Hi ${p.name}! Tell me what you feel like eating.`);
  refresh();
  events?.close();
  events = new EventSource("/api/events");
  events.onmessage = (e) => {
    const { order_id, status } = JSON.parse(e.data);
    bubble("status", `Order ${order_id} is now ${status.replaceAll("_", " ").toLowerCase()}.`);
    refreshOrders();
  };
}

function signedOut() {
  events?.close();
  $("#auth").hidden = false;
  $("#app").hidden = true;
  $("#userbar").hidden = true;
}

$("#userbar").onclick = async (e) => {
  const action = e.target.dataset.action;
  if (action === "logout") {
    await api("/auth/logout", { method: "POST" });
    signedOut();
  }
  if (action === "reset") {
    await api("/chat/reset", { method: "POST" });
    $("#log").replaceChildren();
    bubble("genie", "Fresh start. What would you like?");
  }
  if (action === "profile") openDialog("Your profile", fields(), true, profile);
  if (action === "token") {
    const { token } = await api("/tokens", { method: "POST" });
    openDialog("Connect an MCP client", el("div", {},
      el("p", { textContent: "Server URL" }), el("pre", { textContent: `${location.origin}/mcp` }),
      el("p", { textContent: "Bearer token (shown once, valid 30 days)" }), el("pre", { textContent: token })), false);
  }
};

function openDialog(title, body, editable, values) {
  $("#dialogtitle").textContent = title;
  $("#dialogbody").replaceChildren(body);
  $("#dialogerror").textContent = "";
  $("#dialogsave").hidden = !editable;
  if (values) {
    const form = $("#dialogform");
    for (const key of ["name", "address", "city", "diet", "budget"]) form.elements[key].value = values[key] ?? "";
    for (const box of form.querySelectorAll("[name=allergens]")) box.checked = values.allergens.includes(box.value);
  }
  $("#dialog").showModal();
}
$("#dialogclose").onclick = () => $("#dialog").close();
$("#dialogform").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const data = await api("/me", { method: "PUT", body: readProfile(e.target) });
    profile = data.profile;
    $("#who").textContent = `${profile.name} · ${profile.city} · ${profile.diet}`;
    $("#dialog").close();
    refresh();
  } catch (err) {
    $("#dialogerror").textContent = err.message;
  }
};

// ---------- cart and orders ----------
function renderCart(cart) {
  const box = $("#cart");
  if (!cart?.items?.length) return void box.replaceChildren(el("p", { className: "muted", textContent: "Nothing here yet." }));
  box.replaceChildren(
    el("p", { className: "muted", textContent: cart.restaurant_name }),
    el("ul", {}, ...cart.items.map((i) => el("li", {},
      el("span", { textContent: `${i.quantity} × ${i.name}` }), el("span", { textContent: `₹${i.line_total}` })))),
    el("p", { className: "total" }, el("span", { textContent: "Total" }), el("span", { textContent: `₹${cart.total}` })),
    el("p", { className: "muted", textContent: `About ${cart.eta_minutes} min to ${cart.delivery_address}` }),
    ...cart.warnings.map((w) => el("p", { className: "warn", textContent: w })),
  );
}

async function refreshOrders() {
  const { orders } = await api("/orders");
  $("#orders").replaceChildren(...(orders.length ? orders.slice(0, 5).map((o) => el("div", { className: "order" },
    el("div", {}, el("strong", { textContent: o.restaurant_name }), el("span", { textContent: ` ₹${o.total}` })),
    el("span", { className: `badge ${o.status}`, textContent: o.status.replaceAll("_", " ") }),
    o.cancellable ? el("button", {
      type: "button", className: "link", textContent: "Cancel",
      onclick: async () => {
        await api(`/orders/${o.order_id}/cancel`, { method: "POST" }).catch((e) => bubble("status", e.message));
        refreshOrders();
      },
    }) : null)) : [el("p", { className: "muted", textContent: "No orders yet." })]));
}

async function refresh() {
  renderCart(await api("/cart"));
  await refreshOrders();
}

// ---------- chat ----------
function bubble(kind, text = "") {
  const node = el("div", { className: `msg ${kind}`, textContent: text });
  $("#log").append(node);
  node.scrollIntoView({ block: "end" });
  return node;
}

function summarise(result) {
  if (!result) return "";
  if (result.error) return result.error.message;
  if (result.restaurants) return `${result.total_matches} restaurants matched`;
  if (result.confirmation_id) return `preview ready, ₹${result.cart.total}`;
  if (result.order_id) return `${result.order_id}: ${result.status}`;
  if (result.restaurant && result.items) return `${result.items.length} safe dishes, ${result.blocked.length} blocked`;
  if (result.items) return `cart total ₹${result.total}`;
  return "done";
}

async function send(message) {
  bubble("user", message);
  const button = $("#send");
  button.disabled = true;
  const traces = new Map();
  let reply = null;
  let spoken = "";
  const handle = (e) => {
    if (e.type === "text") {
      reply ??= bubble("genie");
      reply.textContent = (reply.textContent + e.text).trimStart();
      spoken += e.text;
      reply.scrollIntoView({ block: "end" });
    } else if (e.type === "tool") {
      let trace = traces.get(e.id);
      if (!trace) {
        trace = el("details", { className: "trace" }, el("summary"), el("pre"));
        traces.set(e.id, trace);
        $("#log").append(trace);
        reply = null;
      }
      const icon = e.status === "running" ? "⏳" : e.status === "ok" ? "✓" : "✕";
      trace.firstChild.textContent = `${icon} ${e.name} ${e.status === "running" ? "" : `· ${summarise(e.result)} · ${e.ms} ms`}`;
      trace.lastChild.textContent = JSON.stringify({ arguments: e.args, result: e.result }, null, 2);
      trace.scrollIntoView({ block: "end" });
    } else if (e.type === "cart") renderCart(e.cart);
    else if (e.type === "error") bubble("status", e.message);
  };

  try {
    const res = await fetch("/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message }),
    });
    if (res.status === 401) return signedOut();
    if (!res.ok) throw new Error((await res.json()).error.message);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const parts = buffer.split("\n\n");
      buffer = parts.pop();
      for (const part of parts) if (part.startsWith("data: ")) handle(JSON.parse(part.slice(6)));
    }
    if ($("#speak").checked && spoken && window.speechSynthesis) {
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(spoken.replace(/[•⚠️]/g, "").replaceAll("₹", "rupees ")));
    }
    await refreshOrders();
  } catch (err) {
    bubble("status", err.message);
  } finally {
    button.disabled = false;
    $("#message").focus();
  }
}

$("#chatform").onsubmit = (e) => {
  e.preventDefault();
  const message = $("#message").value.trim();
  if (!message || $("#send").disabled) return;
  $("#message").value = "";
  send(message);
};

// ---------- voice input ----------
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Recognition) {
  const recognition = new Recognition();
  recognition.lang = "en-IN";
  recognition.onresult = (e) => {
    $("#message").value = e.results[0][0].transcript;
    $("#chatform").requestSubmit();
  };
  recognition.onend = () => $("#mic").classList.remove("on");
  $("#mic").hidden = false;
  $("#mic").onclick = () => {
    $("#mic").classList.add("on");
    recognition.start();
  };
}

api("/me").then((d) => signedIn(d.profile)).catch(signedOut);
