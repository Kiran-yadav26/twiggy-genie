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
  if (res.status === 401 && profile) signedOut();
  if (!res.ok) throw Object.assign(new Error(data.error?.message ?? `Request failed (${res.status})`), { code: data.error?.code });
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

let currentView = "chat";
let lastOrderMenuId = null;

function setVoiceStatus(message = "") {
  const node = $("#voice-status");
  if (!node) return;
  node.textContent = message;
  node.hidden = !message;
}

function setAuthMode(signup) {
  signingUp = signup;
  $("#signupfields").hidden = $("#signupfields").disabled = !signingUp;
  $("#authtitle").textContent = signingUp ? "Sign up" : "Log in";
  $("#switch").textContent = signingUp ? "Have an account? Log in" : "New here? Sign up";
  $("#authform").password.setAttribute("autocomplete", signingUp ? "new-password" : "current-password");
  $("#autherror").textContent = "";
}

$("#signupfields").append(fields());
$("#switch").onclick = () => setAuthMode(!signingUp);
$("#authform").onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  const submit = form.querySelector('button[type="submit"]');
  const credentials = { email: form.email.value, password: form.password.value };
  submit.disabled = true;
  $("#autherror").textContent = "";
  try {
    const body = signingUp ? { ...credentials, ...readProfile(form) } : credentials;
    const data = await api(signingUp ? "/auth/signup" : "/auth/login", { method: "POST", body });
    form.reset();
    signedIn(data.profile);
  } catch (err) {
    $("#autherror").textContent = err.message;
  } finally {
    submit.disabled = false;
  }
};

function signedIn(p) {
  profile = p;
  $("#auth").hidden = true;
  $("#app").hidden = false;
  $("#userbar").hidden = false;
  $("#tabs").hidden = false;
  showView("chat");
  $("#who").textContent = `${p.name} · ${p.city} · ${p.diet}`;
  $("#log").replaceChildren();
  bubble("genie", `Hi ${p.name}! Tell me what you feel like eating.`);
  refresh().catch(showError);
  events?.close();
  events = new EventSource("/api/events");
  events.onmessage = (e) => {
    try {
      const { order_id, status } = JSON.parse(e.data);
      bubble("status", `Order ${order_id} is now ${status.replaceAll("_", " ").toLowerCase()}.`);
      refreshOrders().catch(showError);
    } catch {
      // Ignore malformed heartbeat payloads.
    }
  };
}

function signedOut() {
  profile = null;
  lastOrderMenuId = null;
  stopListening();
  window.speechSynthesis?.cancel();
  $("#tabs").hidden = true;
  events?.close();
  events = null;
  setAuthMode(false);
  // Nothing from this account may still be on screen when someone else logs in.
  for (const id of ["#log", "#cart", "#results", "#orders"]) $(id)?.replaceChildren();
  $("#auth").hidden = false;
  $("#app").hidden = true;
  $("#userbar").hidden = true;
}

$("#userbar").onclick = async (e) => {
  const action = e.target.dataset.action;
  if (!action) return;
  try {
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
  } catch (err) {
    showError(err);
  }
};

function openDialog(title, body, editable, values) {
  $("#dialogtitle").textContent = title;
  $("#dialogbody").replaceChildren(body);
  $("#dialogerror").textContent = "";
  $("#dialogsave").hidden = !editable;
  $("#dialogsave").disabled = false;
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
  const save = $("#dialogsave");
  save.disabled = true;
  $("#dialogerror").textContent = "";
  try {
    const data = await api("/me", { method: "PUT", body: readProfile(e.target) });
    profile = data.profile;
    $("#who").textContent = `${profile.name} · ${profile.city} · ${profile.diet}`;
    $("#dialog").close();
    await refresh();
    if (currentView === "browse") {
      if (lastOrderMenuId) await openMenu(lastOrderMenuId);
      else await search();
    }
  } catch (err) {
    $("#dialogerror").textContent = err.message;
  } finally {
    save.disabled = false;
  }
};

// ---------- tabs ----------
function showView(name) {
  currentView = name;
  for (const view of document.querySelectorAll(".view")) view.hidden = view.id !== `view-${name}`;
  for (const tab of $("#tabs").children) tab.setAttribute("aria-pressed", String(tab.dataset.view === name));
  if (name === "browse") search().catch(showError);
  if (name === "orders") refreshOrders().catch(showError);
}
$("#tabs").onclick = (e) => e.target.dataset.view && showView(e.target.dataset.view);

const muted = (textContent) => el("p", { className: "muted", textContent });
const button = (textContent, onclick, className = "") => el("button", { type: "button", textContent, onclick, className });
const rupees = (n) => `₹${n}`;
function showError(err) {
  $("#toast")?.remove();
  const toast = el("div", { id: "toast", role: "alert", textContent: err.message });
  document.body.append(toast);
  setTimeout(() => toast.remove(), 5000);
}

// ---------- restaurants and menus ----------
function dishRow(dish, canAdd = true) {
  const addBtn = button("Add", () => addToCart({ dish_id: dish.dish_id }).catch(showError));
  addBtn.disabled = !canAdd;
  return el("li", { className: "dish" },
    el("div", {},
      el("span", { className: `dot ${dish.veg_type}`, title: dish.veg_type }),
      el("strong", { textContent: dish.name }),
      muted(`${rupees(dish.price)} · ★ ${dish.rating} · ${dish.eta_minutes} min · spice ${dish.spice_level}/5`
        + (dish.allergens.length ? ` · contains ${dish.allergens.join(", ").replaceAll("_", " ")}` : ""))),
    addBtn);
}

const restaurantHead = (r) => el("div", {},
  el("h3", { textContent: r.name }),
  muted(`${r.cuisine} · ★ ${r.rating} · ${r.open_hours}${r.is_open ? "" : " · Closed"}`));

async function search() {
  lastOrderMenuId = null;
  $("#results").replaceChildren(muted("Loading restaurants…"));
  const data = new FormData($("#filters"));
  const params = new URLSearchParams({ limit: "20" });
  for (const [key, value] of data) if (value) params.set(key, key === "veg_only" ? "true" : value);
  const { restaurants } = await api(`/restaurants?${params}`);
  $("#results").replaceChildren(...(restaurants.length ? restaurants.map((r) => el("article", { className: "card" },
    restaurantHead(r),
    el("ul", {}, ...r.matching_dishes.map((d) => dishRow(d, r.is_open))),
    button("See full menu", () => openMenu(r.restaurant_id).catch(showError), "link"),
  )) : [muted(`Nothing in ${profile.city} matches that with your diet and allergies. Try fewer filters.`)]));
}
$("#filters").onsubmit = (e) => {
  e.preventDefault();
  search().catch(showError);
};

async function openMenu(id) {
  lastOrderMenuId = id;
  $("#results").replaceChildren(muted("Loading menu…"));
  const menu = await api(`/restaurants/${id}/menu`);
  const canAdd = Boolean(menu.restaurant.is_open && menu.deliverable);
  const notice = !menu.deliverable
    ? el("p", { className: "warn", textContent: `This restaurant does not deliver to ${profile.city}.` })
    : !menu.restaurant.is_open
      ? el("p", { className: "warn", textContent: "This restaurant is currently closed." })
      : null;
  $("#results").replaceChildren(
    button("← All restaurants", () => search().catch(showError), "link"),
    el("article", { className: "card" }, restaurantHead(menu.restaurant), notice,
      el("ul", {}, ...menu.items.map((d) => dishRow(d, canAdd)))),
    menu.blocked.length ? el("details", { className: "card" },
      el("summary", { textContent: `${menu.blocked.length} dishes hidden for your diet or allergies` }),
      el("ul", {}, ...menu.blocked.map((d) => el("li", {}, el("span", { textContent: d.name }),
        el("span", { className: "muted", textContent: d.reasons.join(", ") }))))) : null,
  );
}

// ---------- cart and checkout ----------
async function addToCart(item) {
  try {
    renderCart(await api("/cart/items", { method: "POST", body: item }));
    return true;
  } catch (err) {
    if (err.code !== "DIFFERENT_RESTAURANT") throw err;
    if (!confirm("Your cart has dishes from another restaurant. Empty it and add this one?")) return false;
    renderCart(await api("/cart/items", { method: "POST", body: { ...item, replace_cart: true } }));
    return true;
  }
}

function renderCart(cart) {
  const box = $("#cart");
  if (!cart?.items?.length) return void box.replaceChildren(muted("Nothing here yet."));
  const setQuantity = (dish_id, quantity) => () => addToCart({ dish_id, quantity, mode: "set" }).catch(showError);
  box.replaceChildren(
    muted(cart.restaurant_name),
    el("ul", {}, ...cart.items.map((i) => el("li", { className: "line" },
      el("span", { textContent: i.name }),
      el("span", { className: "stepper" },
        el("button", { type: "button", textContent: "−", ariaLabel: `One less ${i.name}`, onclick: setQuantity(i.dish_id, i.quantity - 1) }),
        el("span", { textContent: i.quantity }),
        el("button", { type: "button", textContent: "+", ariaLabel: `One more ${i.name}`, onclick: setQuantity(i.dish_id, i.quantity + 1) })),
      el("span", { textContent: rupees(i.line_total) })))),
    el("p", { className: "total" }, el("span", { textContent: "Total" }), el("span", { textContent: rupees(cart.total) })),
    muted(`About ${cart.eta_minutes} min to ${cart.delivery_address}`),
    ...cart.warnings.map((w) => el("p", { className: "warn", textContent: w })),
    el("div", { className: "row" },
      button("Clear", async () => {
        try {
          renderCart(await api("/cart", { method: "DELETE" }));
        } catch (err) {
          showError(err);
        }
      }),
      button("Checkout", () => checkout().catch(showError), "primary")),
  );
}

async function checkout() {
  const preview = await api("/cart/preview", { method: "POST", body: {} });
  const { cart } = preview;
  let confirmedAmount = false;
  $("#checkoutbody").replaceChildren(
    muted(cart.restaurant_name),
    el("ul", {}, ...cart.items.map((i) => el("li", {},
      el("span", { textContent: `${i.quantity} × ${i.name}` }), el("span", { textContent: rupees(i.line_total) })))),
    el("p", { className: "total" }, el("span", { textContent: "To pay on delivery" }), el("span", { textContent: rupees(cart.total) })),
    muted(`Arrives in about ${cart.eta_minutes} min at ${cart.delivery_address}`),
    ...cart.warnings.map((w) => el("p", { className: "warn", textContent: w })),
  );
  $("#checkouterror").textContent = "";
  $("#place").textContent = "Place order";
  $("#place").disabled = false;
  $("#place").onclick = async () => {
    if (preview.requires_high_value_confirmation && !confirmedAmount) {
      confirmedAmount = true;
      $("#place").textContent = `Yes, I confirm ${rupees(cart.total)}`;
      return;
    }
    $("#place").disabled = true;
    $("#checkouterror").textContent = "";
    try {
      await api("/orders", {
        method: "POST",
        body: { confirmation_id: preview.confirmation_id, confirm_high_value: confirmedAmount },
      });
      $("#checkout").close();
      await refresh();
      showView("orders");
    } catch (err) {
      $("#checkouterror").textContent = err.message;
      $("#place").disabled = false;
      if (err.code === "INVALID_CONFIRMATION" || err.code === "CART_CHANGED") {
        $("#place").textContent = "Refresh preview";
        $("#place").onclick = () => checkout().catch(showError);
      }
    }
  };
  $("#checkout").showModal();
}
$("#checkoutclose").onclick = () => $("#checkout").close();

// ---------- orders ----------
const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const words = (status) => status.replaceAll("_", " ").toLowerCase();

async function reorder(order) {
  for (const [n, item] of order.items.entries()) {
    const line = { dish_id: item.dish_id, quantity: item.quantity, mode: "set" };
    // Only the first line may replace the cart, after asking.
    if (n === 0) {
      const added = await addToCart(line);
      if (!added) return;
    } else renderCart(await api("/cart/items", { method: "POST", body: line }));
  }
}

async function refreshOrders() {
  const { orders } = await api("/orders");
  $("#orders").replaceChildren(...(orders.length ? orders.map((o) => el("article", { className: "card" },
    el("h3", { textContent: `${o.restaurant_name} · ${rupees(o.total)}` }),
    muted(`${new Date(o.placed_at).toLocaleString()} · ${o.order_id}`),
    el("p", { textContent: o.items.map((i) => `${i.quantity} × ${i.name}`).join(", ") }),
    o.status === "CANCELLED"
      ? el("span", { className: "badge", textContent: "cancelled" })
      : el("ol", { className: "steps" }, ...STEPS.map((s, i) =>
        el("li", { className: i <= STEPS.indexOf(o.status) ? "done" : "", textContent: words(s) }))),
    el("div", { className: "row" },
      o.cancellable ? el("button", {
        type: "button",
        textContent: "Cancel order",
        onclick: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            await api(`/orders/${o.order_id}/cancel`, { method: "POST" });
          } catch (err) {
            showError(err);
          } finally {
            await refreshOrders().catch(showError);
          }
        },
      }) : null,
      button("Order again", () => reorder(o).catch(showError))),
  )) : [muted("No orders yet.")]));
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
  const sendButton = $("#send");
  sendButton.disabled = true;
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
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error?.message ?? `Request failed (${res.status})`);
    }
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
    if (buffer.startsWith("data: ")) handle(JSON.parse(buffer.slice(6)));
    if ($("#speak").checked && spoken && window.speechSynthesis) {
      const lang = $("#voice-lang").value || "en-IN";
      const utterance = new SpeechSynthesisUtterance(spoken.replace(/[•⚠️]/g, "").replaceAll("₹", "rupees "));
      utterance.lang = lang;
      const voices = speechSynthesis.getVoices();
      const match = voices.find((v) => v.lang === lang) || voices.find((v) => v.lang.startsWith(lang.split("-")[0]));
      if (match) utterance.voice = match;
      speechSynthesis.cancel();
      speechSynthesis.speak(utterance);
    }
    await refreshOrders();
  } catch (err) {
    bubble("status", err.message);
  } finally {
    sendButton.disabled = false;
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

$("#chips").onclick = (e) => {
  if (e.target.tagName === "BUTTON" && !$("#send").disabled) send(e.target.textContent);
};

// ---------- voice input ----------
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let listening = false;

function setMicState(active) {
  listening = active;
  $("#mic").classList.toggle("on", active);
  $("#mic").setAttribute("aria-pressed", String(active));
  $("#mic").setAttribute("aria-label", active ? "Stop voice input" : "Start voice input");
  $("#mic").title = active ? "Stop listening" : "Speak your order";
}

function stopListening() {
  if (recognition && listening) {
    try {
      recognition.stop();
    } catch {
      // Ignore if already stopped.
    }
  }
  setMicState(false);
}

const VOICE_ERRORS = {
  "not-allowed": "Microphone permission denied. Allow microphone access or type your message.",
  "service-not-allowed": "Voice recognition is blocked in this browser. You can keep typing instead.",
  "audio-capture": "No microphone was found. Check your microphone or type your message.",
  "no-speech": "No speech detected. Tap the microphone and try again.",
  network: "Voice recognition hit a network error. Please try again or type your message.",
};

if (Recognition) {
  recognition = new Recognition();
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  recognition.lang = $("#voice-lang").value;
  recognition.onresult = (e) => {
    const transcript = e.results?.[0]?.[0]?.transcript?.trim();
    setVoiceStatus("");
    if (transcript) {
      $("#message").value = transcript;
      $("#chatform").requestSubmit();
    }
  };
  recognition.onerror = (e) => {
    setMicState(false);
    if (e.error === "aborted") {
      setVoiceStatus("");
      return;
    }
    setVoiceStatus(VOICE_ERRORS[e.error] ?? "Voice input could not understand that. Please try again or type.");
  };
  recognition.onend = () => setMicState(false);
  $("#voice-lang").onchange = () => {
    if (listening) stopListening();
    recognition.lang = $("#voice-lang").value;
    setVoiceStatus(`Voice language set to ${$("#voice-lang").value === "hi-IN" ? "Hindi (hi-IN)" : "English (en-IN)"}.`);
  };
  $("#mic").onclick = () => {
    if (listening) {
      stopListening();
      setVoiceStatus("");
      return;
    }
    recognition.lang = $("#voice-lang").value;
    setVoiceStatus(`Listening (${recognition.lang})…`);
    setMicState(true);
    try {
      recognition.start();
    } catch {
      setMicState(false);
      setVoiceStatus("Could not start microphone. Please try again or type your message.");
    }
  };
} else {
  $("#mic").disabled = true;
  $("#mic").title = "Voice input is not supported in this browser";
  $("#mic").setAttribute("aria-label", "Voice input unavailable in this browser");
  $("#voice-lang").onchange = () => {
    setVoiceStatus(`Voice input isn't supported here; replies can still be spoken in ${$("#voice-lang").value === "hi-IN" ? "Hindi" : "English"}.`);
  };
}

// /session answers 200 either way, so a first visit doesn't log a 401 in the console.
api("/session").then((d) => (d.profile ? signedIn(d.profile) : signedOut())).catch((err) => {
  signedOut();
  $("#autherror").textContent = err.message;
});
