(function () {
  var poll = null, lastCount = -1;

  var style = document.createElement("style");
  style.textContent =
    "#chatFab{position:fixed;bottom:14px;left:14px;z-index:60;background:#075E54;color:#fff;border:0;border-radius:999px;padding:12px 18px;font-size:15px;box-shadow:0 4px 14px rgba(0,0,0,.25)}" +
    "#chatFab .badge{background:#e53935;color:#fff;border-radius:999px;padding:1px 8px;font-size:12px;margin-inline-start:6px}" +
    "#pageChat{position:fixed;inset:0;z-index:70;background:#f7f7f2;display:flex;flex-direction:column;padding:14px;padding-bottom:20px}" +
    "#pageChat[hidden]{display:none}" +
    "#chatMessages{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding:12px;background:#ECE5DD;border-radius:14px}" +
    ".chat-bubble{max-width:78%;padding:8px 12px;border-radius:12px;background:#fff;align-self:flex-start;box-shadow:0 1px 2px rgba(0,0,0,.12)}" +
    ".chat-bubble.mine{background:#DCF8C6;align-self:flex-end}" +
    ".chat-bubble small{display:block;color:#075E54;font-size:11px;margin-bottom:2px}" +
    ".chat-bubble p{margin:0;font-size:15px;color:#111827;white-space:pre-wrap;word-break:break-word}" +
    ".chat-bubble time{display:block;text-align:left;color:#6B7280;font-size:10px;margin-top:3px}" +
    "#chatForm{display:flex;gap:8px;margin-top:10px}" +
    "#chatInput{flex:1;padding:12px;border-radius:999px;border:1px solid #ccc;font-size:15px}" +
    "#chatSend{background:#075E54;color:#fff;border:0;border-radius:999px;padding:0 22px;font-size:15px}" +
    "#chatSend:disabled{opacity:.5}";
  document.head.appendChild(style);

  var fab = document.createElement("button");
  fab.id = "chatFab";
  fab.type = "button";
  fab.hidden = true;
  fab.innerHTML = "💬 مراسلة الإدارة";
  document.body.appendChild(fab);

  var page = document.createElement("section");
  page.id = "pageChat";
  page.className = "app-page";
  page.hidden = true;
  page.innerHTML =
    '<div class="section-head"><h2>مراسلة الإدارة</h2><button type="button" id="chatBack" class="refresh-small">رجوع</button></div>' +
    '<div id="chatMessages"><p class="empty">جارٍ تحميل الرسائل...</p></div>' +
    '<p id="chatError" class="suggestions-message error"></p>' +
    '<form id="chatForm"><input id="chatInput" placeholder="اكتب رسالتك..." autocomplete="off"><button id="chatSend" type="submit">إرسال</button></form>';
  document.getElementById("home").appendChild(page);

  pageTargets.chat = "pageChat";

  function loggedIn() {
    return !!currentMember && !!currentSerial && !document.getElementById("home").hidden;
  }

  setInterval(function () { fab.hidden = !loggedIn() || !page.hidden; }, 1000);

  fab.onclick = function () {
    showAppPage("chat");
    loadMessages(true);
    startPoll();
  };

  document.getElementById("chatBack").onclick = function () {
    stopPoll();
    showAppPage("home");
  };

  function startPoll() {
    stopPoll();
    poll = setInterval(function () {
      if (!page.hidden && !document.hidden) loadMessages(false);
    }, 4000);
  }
  function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }

  function fmtTime(ts) {
    if (!ts) return "";
    return new Date(ts).toLocaleTimeString("ar-YE", { hour: "numeric", minute: "2-digit", hour12: true });
  }

  async function loadMessages(scroll) {
    if (!loggedIn()) return;
    try {
      var data = await firebaseRequest("chats/" + encodeURIComponent(currentSerial) + "/messages");
      var items = [];
      if (data && typeof data === "object") {
        for (var id in data) {
          var m = data[id];
          if (m && typeof m === "object") items.push(m);
        }
      }
      items.sort(function (a, b) { return (a.timestamp || 0) - (b.timestamp || 0); });
      var box = document.getElementById("chatMessages");
      if (!items.length) {
        box.innerHTML = '<p class="empty">لا توجد رسائل بعد. اكتب أول رسالة للإدارة.</p>';
      } else {
        box.innerHTML = items.map(function (m) {
          var mine = String(m.sender || "").toUpperCase() === "MEMBER";
          return '<div class="chat-bubble' + (mine ? " mine" : "") + '">' +
            "<small>" + (mine ? "أنت" : "الإدارة") + "</small>" +
            "<p>" + esc(m.text || "") + "</p>" +
            "<time>" + fmtTime(m.timestamp) + "</time></div>";
        }).join("");
      }
      if (scroll || items.length !== lastCount) box.scrollTop = box.scrollHeight;
      lastCount = items.length;
      document.getElementById("chatError").textContent = "";
    } catch (e) {
      document.getElementById("chatError").textContent = explainError(e);
    }
  }

  document.getElementById("chatForm").onsubmit = async function (e) {
    e.preventDefault();
    var input = document.getElementById("chatInput");
    var btn = document.getElementById("chatSend");
    var text = input.value.trim();
    if (!text || !loggedIn()) return;
    btn.disabled = true;
    try {
      var now = Date.now();
      var msgId = "msg_" + now;
      await firebaseRequest(
        "chats/" + encodeURIComponent(currentSerial) + "/messages/" + msgId,
        "PUT",
        { id: msgId, sender: "MEMBER", text: text, timestamp: now }
      );
      var meta = {
        serial: currentSerial,
        last_message: text,
        last_sender: "MEMBER",
        updated_at: now
      };
      if (currentMember.id) meta.member_id = Number(currentMember.id);
      if (currentMember.name) meta.member_name = currentMember.name;
      await firebaseRequest("chats/" + encodeURIComponent(currentSerial) + "/meta", "PATCH", meta);
      input.value = "";
      await loadMessages(true);
    } catch (err) {
      document.getElementById("chatError").textContent = explainError(err);
    } finally {
      btn.disabled = false;
      input.focus();
    }
  };
})();
