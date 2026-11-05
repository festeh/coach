package com.example.coach_android.data.websocket

import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

// The sockets keep their own protocols and lifetimes, but can share OkHttp's
// connection pool, dispatcher, and timeout configuration.
internal object WebSocketTransport {
    val client: OkHttpClient =
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MINUTES)
            // A socket the network dropped without a word (a Wi-Fi to mobile
            // switch, a long doze) still looks open, and what is sent on it
            // goes nowhere. A ping that gets no pong fails it, so the
            // reconnect starts within two intervals, not when TCP gives up.
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
}
