package com.example.coach_android.data.agentchat

import android.util.Log
import com.example.coach_android.data.websocket.ReconnectScheduler
import com.example.coach_android.data.websocket.WebSocketTransport
import com.example.coach_android.util.SafeUrl
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.time.Instant
import java.time.OffsetDateTime

// Frame kinds on the chat socket — mirror my-agents' WsIn/WsOut enums.
private object ClientFrame {
    const val MESSAGE = "message"
}

private object ServerFrame {
    const val HISTORY = "history"
    const val CHUNK = "chunk"
    const val OK = "ok"
    const val ASK = "ask"
    const val DONE = "done"
    const val ERROR = "error"
    const val PONG = "pong"
}

private object HistoryRole {
    const val HUMAN = "human"
    const val AI = "ai"
}

/**
 * WebSocket client to the my-agents server's coach agent at
 * `<baseUrl>/api/coach/ws/<THREAD_ID>`.
 *
 * One instance is constructed by AppContainer. The chat Activity connects
 * when foregrounded (`connect()`) and disconnects when backgrounded
 * (`disconnect()`). Thread state lives server-side; history is replayed
 * on each connect.
 */
class AgentChatService(
    baseUrl: String,
    apiToken: String = "",
) {
    private val tag = "AgentChatService"

    private val wsUrl: String =
        if (baseUrl.isBlank()) {
            ""
        } else {
            val trimmed = baseUrl.trimEnd('/')
            val scheme =
                when {
                    trimmed.startsWith("https://") -> "wss://"
                    trimmed.startsWith("http://") -> "ws://"
                    trimmed.startsWith("wss://") || trimmed.startsWith("ws://") -> ""
                    else -> "wss://"
                }
            val withoutScheme =
                trimmed
                    .removePrefix("https://")
                    .removePrefix("http://")
                    .removePrefix("wss://")
                    .removePrefix("ws://")
            // Token in the query, matching the browser clients — Caddy checks it.
            val auth = if (apiToken.isEmpty()) "" else "?token=$apiToken"
            "$scheme$withoutScheme/api/coach/ws/$THREAD_ID$auth"
        }

    private val json = Json { ignoreUnknownKeys = true }

    private val client = WebSocketTransport.client

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    // Where the chat socket stands. Every change happens under `lock`.
    private enum class Link {
        OFF, // no screen wants it
        WAITING, // wanted; the next retry is pending
        CONNECTING,
        OPEN, // up, but the thread is not replayed yet
        READY, // thread replayed: a message sent now reaches the coach and stays in view
    }

    private val lock = Any()
    private var link = Link.OFF

    // The current socket. Callbacks from any other are from an older socket
    // and are ignored: a close that landed after Retry had opened a new socket
    // used to mark the healthy one as down, and every reason sent on it fell
    // back to a free pass until something else reconnected.
    private var connection: Connection? = null

    private val reconnect = ReconnectScheduler(scope, BASE_RECONNECT_DELAY_MS)

    private val _events = MutableSharedFlow<ChatEvent>(extraBufferCapacity = Channel.UNLIMITED)
    val events: SharedFlow<ChatEvent> = _events.asSharedFlow()

    // Emitted in place, on the caller's thread: OkHttp hands frames over one at
    // a time, so chunks reach the chat in the order the server sent them. A
    // coroutine per frame on the IO pool used to reorder them and garble the
    // streamed reply. The buffer is unbounded, so tryEmit never drops one.
    private fun emit(event: ChatEvent) {
        _events.tryEmit(event)
    }

    // Connects right away, skipping any backoff wait still pending: someone is
    // looking at the chat, or waiting to send.
    fun connect() {
        if (wsUrl.isEmpty()) {
            Log.w(tag, "Agent chat URL not configured")
            emit(ChatEvent.Error("Agent server URL not configured"))
            return
        }
        reconnect.reset()
        synchronized(lock) { if (link == Link.OFF || link == Link.WAITING) open() }
    }

    fun disconnect() {
        Log.i(tag, "Disconnecting agent chat WebSocket")
        reconnect.reset()
        synchronized(lock) {
            link = Link.OFF
            connection?.socket?.close(1000, "Client disconnecting")
            connection = null
        }
    }

    // `blocked` names the app the user was walled from, so the coach can ask
    // about it; null when the chat was opened by hand. False unless the socket
    // is READY; the caller keeps the message for the next connection.
    fun send(
        content: String,
        blocked: String? = null,
    ): Boolean {
        val socket = synchronized(lock) { connection?.socket?.takeIf { link == Link.READY } } ?: return false
        val frame =
            json.encodeToString(
                JsonObject.serializer(),
                buildJsonObject {
                    put("type", JsonPrimitive(ClientFrame.MESSAGE))
                    put("content", JsonPrimitive(content))
                    if (blocked != null) {
                        put("context", buildJsonObject { put("blocked", JsonPrimitive(blocked)) })
                    }
                },
            )
        return socket.send(frame)
    }

    // Under `lock`.
    private fun open() {
        // A socket still half-open from before must not linger beside the new one.
        connection?.socket?.cancel()
        val next = Connection()
        connection = next
        link = Link.CONNECTING
        emit(ChatEvent.Connecting)
        Log.i(tag, "Connecting to agent chat: ${SafeUrl.redacted(wsUrl)}")
        next.socket = client.newWebSocket(Request.Builder().url(wsUrl).build(), next)
    }

    private inner class Connection : WebSocketListener() {
        var socket: WebSocket? = null

        override fun onOpen(webSocket: WebSocket, response: Response) {
            synchronized(lock) {
                if (connection !== this) {
                    webSocket.cancel()
                    return
                }
                Log.i(tag, "Agent chat connected")
                link = Link.OPEN
                emit(ChatEvent.Connected)
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            synchronized(lock) { if (connection === this) handleMessage(text) }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            Log.e(tag, "Agent chat error: ${t.message}")
            lost(t.message ?: "Connection failed")
        }

        // The server is closing (a restart, say). Close back right away rather
        // than wait out the server's timeout, then reconnect.
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            Log.i(tag, "Agent chat closing: $code $reason")
            webSocket.close(1000, null)
            lost("Coach closed the connection")
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            lost("Connection closed")
        }

        // This socket is gone: say so once, and retry until disconnect() —
        // never a fixed number of tries, which used to leave the chat dead
        // after a server restart.
        private fun lost(reason: String) {
            val wasUp =
                synchronized(lock) {
                    if (connection !== this || link == Link.WAITING) return
                    val up = link == Link.OPEN || link == Link.READY
                    link = Link.WAITING
                    emit(ChatEvent.Disconnected(reason))
                    up
                }
            // A socket that got up earns the shortest wait again.
            if (wasUp) reconnect.reset()
            val delayMs = reconnect.schedule { synchronized(lock) { if (link == Link.WAITING) open() } } ?: return
            Log.i(tag, "Agent chat reconnect attempt ${reconnect.attempts} in ${delayMs / 1000}s")
        }
    }

    private fun handleMessage(text: String) {
        try {
            val obj = json.decodeFromString<JsonObject>(text)
            when (obj["type"]?.jsonPrimitive?.content) {
                ServerFrame.HISTORY -> {
                    val arr = obj["messages"] as? JsonArray ?: JsonArray(emptyList())
                    val messages =
                        arr.mapNotNull { el ->
                            val m = el.jsonObject
                            val role = m["role"]?.jsonPrimitive?.content
                            val content = m["content"]?.jsonPrimitive?.content ?: return@mapNotNull null
                            val mapped =
                                when (role) {
                                    HistoryRole.HUMAN -> ChatMessage.Role.USER
                                    HistoryRole.AI -> ChatMessage.Role.ASSISTANT
                                    else -> return@mapNotNull null
                                }
                            ChatMessage(
                                role = mapped,
                                content = content,
                                at = parseInstant(m["at"]),
                                ok = event(m["events"], ServerFrame.OK)?.let(::parseOk),
                                question = event(m["events"], ServerFrame.ASK)?.let(::parseQuestion),
                            )
                        }
                    link = Link.READY
                    emit(ChatEvent.History(messages))
                }
                ServerFrame.CHUNK -> {
                    val piece = obj["content"]?.jsonPrimitive?.content ?: return
                    emit(ChatEvent.Chunk(piece))
                }
                ServerFrame.OK -> {
                    val offer = parseOk(obj) ?: return
                    emit(ChatEvent.Ok(offer))
                }
                ServerFrame.ASK -> {
                    val question = parseQuestion(obj) ?: return
                    emit(ChatEvent.Ask(question))
                }
                ServerFrame.DONE -> {
                    emit(ChatEvent.Done)
                }
                ServerFrame.ERROR -> {
                    val message = obj["message"]?.jsonPrimitive?.content ?: "Unknown error"
                    Log.e(tag, "Server error frame: $message (raw=$text)")
                    emit(ChatEvent.Error(message))
                }
                ServerFrame.PONG -> {}
                else -> Log.d(tag, "Ignoring frame: $text")
            }
        } catch (e: Exception) {
            Log.e(tag, "Failed to parse frame: ${e.message}")
        }
    }

    // One of a history entry's events, as the server replays them: the reply's
    // OK or its question, if it carried one.
    private fun event(
        events: JsonElement?,
        type: String,
    ): JsonObject? =
        (events as? JsonArray)
            ?.mapNotNull { it as? JsonObject }
            ?.firstOrNull { it["type"]?.jsonPrimitive?.content == type }

    private fun parseOk(obj: JsonObject): OkOffer? {
        val minutes = (obj["minutes"] as? JsonPrimitive)?.intOrNull
        val at = parseInstant(obj["at"])
        if (minutes == null || at == null) {
            Log.w(tag, "Ignoring malformed ok event: $obj")
            return null
        }
        return OkOffer(minutes = minutes, at = at)
    }

    private fun parseQuestion(obj: JsonObject): Question? {
        val minChars = (obj["min_chars"] as? JsonPrimitive)?.intOrNull
        val at = parseInstant(obj["at"])
        if (minChars == null || at == null) {
            Log.w(tag, "Ignoring malformed ask event: $obj")
            return null
        }
        return Question(minChars = minChars, at = at)
    }

    // OffsetDateTime takes both "Z" and "+00:00"; Instant.parse on older
    // runtimes only takes the former.
    private fun parseInstant(value: JsonElement?): Instant? =
        try {
            OffsetDateTime.parse((value as JsonPrimitive).content).toInstant()
        } catch (e: Exception) {
            null
        }

    fun dispose() {
        disconnect()
        scope.cancel()
    }

    companion object {
        private const val BASE_RECONNECT_DELAY_MS = 1500L

        // Every device talks in this one thread, so the coach hears the phone
        // and the browser alike. The server keeps the last 30 days of it.
        const val THREAD_ID = "main"
    }
}
