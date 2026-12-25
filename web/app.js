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
  $("#tabs").hidden = false;
  showView("chat");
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
  profile = null;
  $("#tabs").hidden = true;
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

// ---------- tabs ----------
function showView(name) {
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
function dishRow(dish) {
  return el("li", { className: "dish" },
    el("div", {},
      el("span", { className: `dot ${dish.veg_type}`, title: dish.veg_type }),
      el("strong", { textContent: dish.name }),
      muted(`${rupees(dish.price)} · ★ ${dish.rating} · ${dish.eta_minutes} min · spice ${dish.spice_level}/5`
        + (dish.allergens.length ? ` · contains ${dish.allergens.join(", ").replaceAll("_", " ")}` : ""))),
    button("Add", () => addToCart({ dish_id: dish.dish_id }).catch(showError)));
}

const restaurantHead = (r) => el("div", {},
  el("h3", { textContent: r.name }),
  muted(`${r.cuisine} · ★ ${r.rating} · ${r.open_hours}${r.is_open ? "" : " · Closed"}`));

async function search() {
  const data = new FormData($("#filters"));
  const params = new URLSearchParams({ limit: "20" });
  for (const [key, value] of data) if (value) params.set(key, key === "veg_only" ? "true" : value);
  const { restaurants } = await api(`/restaurants?${params}`);
  $("#results").replaceChildren(...(restaurants.length ? restaurants.map((r) => el("article", { className: "card" },
    restaurantHead(r),
    el("ul", {}, ...r.matching_dishes.map(dishRow)),
    button("See full menu", () => openMenu(r.restaurant_id).catch(showError), "link"),
  )) : [muted(`Nothing in ${profile.city} matches that with your diet and allergies. Try fewer filters.`)]));
}
$("#filters").onsubmit = (e) => {
  e.preventDefault();
  search().catch(showError);
};

async function openMenu(id) {
  const menu = await api(`/restaurants/${id}/menu`);
  $("#results").replaceChildren(
    button("← All restaurants", () => search().catch(showError), "link"),
    el("article", { className: "card" }, restaurantHead(menu.restaurant), el("ul", {}, ...menu.items.map(dishRow))),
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
  } catch (err) {
    if (err.code !== "DIFFERENT_RESTAURANT") throw err;
    if (!confirm("Your cart has dishes from another restaurant. Empty it and add this one?")) return;
    renderCart(await api("/cart/items", { method: "POST", body: { ...item, replace_cart: true } }));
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
      button("Clear", async () => renderCart(await api("/cart", { method: "DELETE" }).catch(showError))),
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
    if (n === 0) await addToCart(line);
    else renderCart(await api("/cart/items", { method: "POST", body: line }));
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
      o.cancellable ? button("Cancel order", async () => {
        await api(`/orders/${o.order_id}/cancel`, { method: "POST" }).catch(showError);
        refreshOrders();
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
