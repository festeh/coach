package com.example.coach_android.data.agentchat

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.GlobalScope
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentChatReconnectTest {
    private val server = MockWebServer()
    private lateinit var service: AgentChatService

    @After
    fun stop() {
        service.dispose()
        server.shutdown()
    }

    // Retry closes the old socket while a new one opens. The old one's close
    // landing late must not mark the new one as down, or every reason sent on
    // it would fall back to a free pass.
    @Test
    fun aLateCloseFromTheOldSocketLeavesTheNewOneUp() {
        start(coach(closeReplyDelayMs = 1000), coach())
        await<ChatEvent.History> { service.connect() }
        await<ChatEvent.History> {
            service.disconnect()
            service.connect()
        }
        Thread.sleep(1500)

        assertTrue(service.send("still here"))
    }

    // A message sent before the thread is replayed would be wiped from view
    // by the history; the service holds it off until then.
    @Test
    fun sendWaitsForTheHistory() {
        start(coach(historyDelayMs = 500))
        val history = next<ChatEvent.History>()
        await<ChatEvent.Connected> { service.connect() }

        assertFalse(service.send("too soon"))
        runBlocking { withTimeout(10_000) { history.await() } }
        assertTrue(service.send("now"))
    }

    // A server restart closes the socket; the chat comes back on its own.
    @Test
    fun aServerCloseReconnects() {
        start(coach(closeAfterHistory = true), coach())
        val disconnected = next<ChatEvent.Disconnected>()
        await<ChatEvent.History> { service.connect() }
        runBlocking { withTimeout(10_000) { disconnected.await() } }

        await<ChatEvent.History> {}
        assertTrue(service.send("back"))
    }

    private fun start(vararg sockets: WebSocketListener) {
        sockets.forEach { server.enqueue(MockResponse().withWebSocketUpgrade(it)) }
        server.start()
        service = AgentChatService(server.url("/").toString())
    }

    // Listens for the next event of type T from now on.
    @OptIn(kotlinx.coroutines.DelicateCoroutinesApi::class)
    private inline fun <reified T : ChatEvent> next(): Deferred<ChatEvent> =
        GlobalScope.async(Dispatchers.Default, start = CoroutineStart.UNDISPATCHED) {
            service.events.first { it is T }
        }

    private inline fun <reified T : ChatEvent> await(action: () -> Unit) {
        val event = next<T>()
        action()
        runBlocking { withTimeout(10_000) { event.await() } }
    }

    private fun coach(
        historyDelayMs: Long = 0,
        closeAfterHistory: Boolean = false,
        closeReplyDelayMs: Long = 0,
    ) = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            Thread.sleep(historyDelayMs)
            webSocket.send("""{"type":"history","messages":[]}""")
            if (closeAfterHistory) webSocket.close(1012, "Service restart")
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            Thread.sleep(closeReplyDelayMs)
            webSocket.close(code, reason)
        }
    }
}
