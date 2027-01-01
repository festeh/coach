package com.example.coach_android.ui.chat

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.example.coach_android.FocusMonitorService
import com.example.coach_android.data.agentchat.AgentChatService
import com.example.coach_android.data.agentchat.ChatEvent
import com.example.coach_android.data.agentchat.ChatMessage
import com.example.coach_android.data.agentchat.OkOffer
import com.example.coach_android.data.agentchat.Question
import com.example.coach_android.data.preferences.PreferencesManager
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Duration
import java.time.Instant

// The app the user was walled from: the coach asks about it by name, and the
// OK hands the user back to it.
data class BlockedApp(
    val packageName: String,
    val label: String,
)

// An OK the user can take right now — on the coach's latest reply, or on the
// local offer made when the coach can't be reached.
data class PendingOk(
    val messageIndex: Int,
    val minutes: Int,
    // What the release journals: the reason the OK answered and the reply
    // that carried it.
    val reason: String,
    val reply: String,
    val source: String,
    // The coach's offer, to remember it was taken; null for a local offer.
    val offer: OkOffer?,
)

// The reason the coach owes an answer to, from send until the answer is done.
// Connection retries and streaming share the same silence timeout.
data class Turn(
    val text: String,
    val sentAt: Instant,
    val phase: Phase = Phase.REACHING,
) {
    enum class Phase {
        // Waiting for the coach's connection; the next one sends the reason.
        REACHING,

        // With the coach; the reply is on its way.
        REPLYING,
    }
}

data class ChatUiState(
    val messages: List<ChatMessage> = emptyList(),
    val connecting: Boolean = false,
    val turn: Turn? = null,
    val error: String? = null,
    val agentLocked: Boolean = true,
    val releaseLeftSeconds: Int = 0,
    val blockedApp: BlockedApp? = null,
    val pendingOk: PendingOk? = null,
    // How long the next message has to be: above 1 while the coach waits for
    // a real answer.
    val minChars: Int = 1,
    // Set once the release has landed; the screen hands the user back to the
    // app and calls onReturned().
    val returnTo: BlockedApp? = null,
)

internal enum class InFlight { UNHEARD, ANSWERED, UNANSWERED }

// What a replayed thread says about a turn whose socket dropped. The server
// stamps a message when it takes it, so a match stamped before the phone sent
// it (beyond a little clock skew) is an earlier message in the same words.
internal fun Turn.inFlight(history: List<ChatMessage>): InFlight {
    val heard =
        history.indexOfLast {
            it.role == ChatMessage.Role.USER && it.content == text && it.at?.isBefore(sentAt.minus(CLOCK_SKEW)) == false
        }
    return when {
        heard < 0 -> InFlight.UNHEARD
        history.drop(heard + 1).any { it.role == ChatMessage.Role.ASSISTANT } -> InFlight.ANSWERED
        else -> InFlight.UNANSWERED
    }
}

// What the user said to get the OK at `index`: their last message before it.
// When that answered the coach's question, the request it was asked about goes
// first.
internal fun List<ChatMessage>.reasonFor(index: Int): String {
    val said = mutableListOf<String>()
    for (i in index - 1 downTo 0) {
        if (this[i].role != ChatMessage.Role.USER) continue
        said.add(0, this[i].content)
        val question = getOrNull(i - 1)?.question
        if (question == null || this[i].content.length < question.minChars) break
    }
    return said.joinToString(" — ")
}

// The question still waiting for an answer: the last thing said, and fresh.
internal fun List<ChatMessage>.openQuestion(now: Instant): Question? =
    lastOrNull()?.question?.takeIf { now.isBefore(it.at.plus(OK_LIFETIME)) }

private val OK_LIFETIME: Duration = Duration.ofMinutes(5)

private val CLOCK_SKEW: Duration = Duration.ofSeconds(5)

class ChatViewModel(
    application: Application,
) : AndroidViewModel(application) {
    private val _state = MutableStateFlow(ChatUiState())
    val state: StateFlow<ChatUiState> = _state.asStateFlow()

    private val prefs = PreferencesManager(application)

    private var eventsJob: Job? = null
    private var focusJob: Job? = null
    private var expiryJob: Job? = null
    private var replyTimeout: Job? = null

    // Offers already taken this session, so a replayed history can't hand the
    // same OK out twice.
    private val takenOffers = mutableSetOf<OkOffer>()

    fun onStart() {
        val chat = chatService() ?: run {
            _state.value = _state.value.copy(error = "Chat service not available")
            return
        }
        eventsJob?.cancel()
        eventsJob =
            viewModelScope.launch {
                chat.events.collect { event -> reduce(event) }
            }
        focusJob?.cancel()
        focusJob =
            viewModelScope.launch {
                FocusMonitorService.getInstance()?.getMonitorLogic()?.focusData?.collect { data ->
                    _state.value =
                        _state.value.copy(
                            agentLocked = data.isAgentLocked,
                            releaseLeftSeconds = data.agentReleaseTimeLeft ?: 0,
                        )
                }
            }
        chat.connect()
    }

    fun onStop() {
        eventsJob?.cancel()
        eventsJob = null
        focusJob?.cancel()
        focusJob = null
        chatService()?.disconnect()
    }

    fun setBlockedApp(app: BlockedApp?) {
        _state.value = _state.value.copy(blockedApp = app)
    }

    fun send(content: String) {
        val text = content.trim()
        if (text.isEmpty() || _state.value.turn != null) return
        val turn = Turn(text, Instant.now())
        expiryJob?.cancel()
        _state.value =
            _state.value.copy(
                messages = _state.value.messages + ChatMessage(role = ChatMessage.Role.USER, content = text, at = turn.sentAt),
                turn = turn,
                error = null,
                pendingOk = null,
                minChars = 1,
            )
        waitForReply()
        deliver()
    }

    // Release for the OK's minutes, then — when the chat came from a wall —
    // hand the user back to the app once the release has landed. Launching it
    // any sooner would only wall it again on arrival.
    fun takeOk() {
        val ok = _state.value.pendingOk ?: return
        val monitorLogic =
            FocusMonitorService.getInstance()?.getMonitorLogic() ?: run {
                _state.value = _state.value.copy(error = "Coach service is not available")
                return
            }
        try {
            monitorLogic.release(ok.minutes * 60, ok.reason, ok.reply, ok.source)
        } catch (e: Exception) {
            _state.value = _state.value.copy(error = "Couldn't reach Coach — try OK again")
            return
        }
        ok.offer?.let { takenOffers += it }
        expiryJob?.cancel()
        _state.value = _state.value.copy(pendingOk = null, error = null)

        val app = _state.value.blockedApp ?: return
        viewModelScope.launch {
            withTimeoutOrNull(RELEASE_WAIT_MS) { monitorLogic.focusData.first { !it.isFocused } }
            _state.value = _state.value.copy(returnTo = app, blockedApp = null)
        }
    }

    fun onReturned() {
        _state.value = _state.value.copy(returnTo = null)
    }

    fun reconnect() {
        _state.value = _state.value.copy(error = null)
        chatService()?.let {
            it.disconnect()
            it.connect()
        }
    }

    // Tidies this phone only: what was said so far stays out of view here,
    // and the coach still remembers it. Not mid-reply, which would leave the
    // reply's OK without the reason it answers.
    fun clear() {
        if (_state.value.turn != null) return
        prefs.saveAgentChatClearedAt(Instant.now().toEpochMilli())
        expiryJob?.cancel()
        _state.value = _state.value.copy(messages = visible(_state.value.messages), pendingOk = null, minChars = 1)
    }

    // What this phone shows: everything said after its last clear, and any
    // row without a readable stamp.
    private fun visible(messages: List<ChatMessage>): List<ChatMessage> {
        val clearedAt = prefs.loadAgentChatClearedAt()
        return messages.filter { it.at == null || it.at.toEpochMilli() > clearedAt }
    }

    private fun reduce(event: ChatEvent) {
        when (event) {
            is ChatEvent.History -> {
                val history = visible(event.messages)
                _state.value = _state.value.copy(messages = history, connecting = false, error = null)
                val turn = _state.value.turn
                if (turn == null) showEnding(history) else resume(turn, history)
            }
            is ChatEvent.Disconnected -> {
                val turn = _state.value.turn
                if (turn == null) {
                    _state.value = _state.value.copy(connecting = false, error = event.message)
                } else {
                    // The service is already retrying; the reason waits for
                    // its next connection.
                    _state.value =
                        _state.value.copy(
                            connecting = false,
                            messages = _state.value.messages.settled(),
                            turn = turn.copy(phase = Turn.Phase.REACHING),
                        )
                }
            }
            is ChatEvent.Connecting -> {
                _state.value = _state.value.copy(connecting = true)
            }
            is ChatEvent.Connected -> {
                _state.value = _state.value.copy(connecting = false, error = null)
            }
            is ChatEvent.Chunk -> {
                if (_state.value.turn?.phase != Turn.Phase.REPLYING || event.text.isEmpty()) return
                waitForReply()
                val msgs = _state.value.messages.toMutableList()
                val lastIdx = msgs.indexOfLast { it.role == ChatMessage.Role.ASSISTANT }
                if (lastIdx >= 0 && msgs[lastIdx].streaming) {
                    msgs[lastIdx] =
                        msgs[lastIdx].copy(content = msgs[lastIdx].content + event.text)
                } else {
                    msgs += ChatMessage(
                        role = ChatMessage.Role.ASSISTANT,
                        content = event.text,
                        streaming = true,
                    )
                }
                _state.value = _state.value.copy(messages = msgs)
            }
            is ChatEvent.Ok -> closeReply { it.copy(ok = event.offer) }
            is ChatEvent.Ask -> closeReply { it.copy(question = event.question) }
            is ChatEvent.Done -> {
                if (_state.value.turn?.phase != Turn.Phase.REPLYING) return
                val msgs = _state.value.messages.toMutableList()
                val lastIdx = msgs.indexOfLast { it.role == ChatMessage.Role.ASSISTANT }
                val reply = msgs.getOrNull(lastIdx)
                if (lastIdx <= msgs.indexOfLast { it.role == ChatMessage.Role.USER } ||
                    reply == null || (reply.content.isBlank() && reply.ok == null)
                ) {
                    failTurn()
                    return
                }
                // The reply was said when it finished, not when the bubble for
                // it went up.
                if (lastIdx >= 0 && msgs[lastIdx].streaming) {
                    msgs[lastIdx] = msgs[lastIdx].copy(streaming = false, at = Instant.now())
                }
                _state.value = _state.value.copy(messages = msgs)
                endTurn()
                showEnding(msgs)
            }
            is ChatEvent.Error -> {
                _state.value = _state.value.copy(connecting = false, error = event.message)
                // The coach's side failed the turn; a reason that got no
                // answer still lets the user in.
                if (_state.value.turn != null) failTurn()
            }
        }
    }

    // An OK or a question belongs to this turn's reply: it goes on the reply
    // after the last user message, or on an empty one if the coach said nothing.
    private fun closeReply(withEnding: (ChatMessage) -> ChatMessage) {
        if (_state.value.turn?.phase != Turn.Phase.REPLYING) return
        waitForReply()
        val msgs = _state.value.messages.toMutableList()
        val lastUser = msgs.indexOfLast { it.role == ChatMessage.Role.USER }
        val lastIdx = msgs.indexOfLast { it.role == ChatMessage.Role.ASSISTANT }
        if (lastIdx > lastUser) {
            msgs[lastIdx] = withEnding(msgs[lastIdx])
        } else {
            msgs += withEnding(ChatMessage(role = ChatMessage.Role.ASSISTANT, content = ""))
        }
        _state.value = _state.value.copy(messages = msgs)
    }

    // Sends the turn's reason if the coach is listening. If not, connects now;
    // the next history sends it.
    private fun deliver() {
        val turn = _state.value.turn ?: return
        val chat = chatService() ?: return failTurn()
        if (chat.send(turn.text, _state.value.blockedApp?.label)) {
            _state.value =
                _state.value.copy(
                    messages = _state.value.messages + ChatMessage(role = ChatMessage.Role.ASSISTANT, content = "", streaming = true),
                    turn = turn.copy(phase = Turn.Phase.REPLYING),
                )
        } else {
            chat.connect()
        }
    }

    private fun waitForReply() {
        replyTimeout?.cancel()
        replyTimeout =
            viewModelScope.launch {
                delay(REPLY_TIMEOUT_MS)
                // A late frame belongs to this socket. Close it before
                // allowing the next turn to open a new one.
                chatService()?.disconnect()
                _state.value = _state.value.copy(connecting = false)
                failTurn()
            }
    }

    // A new connection replayed the thread while a turn was open.
    private fun resume(
        turn: Turn,
        history: List<ChatMessage>,
    ) {
        when (turn.inFlight(history)) {
            // Lost on the way: say it again on this connection.
            InFlight.UNHEARD -> {
                _state.value =
                    _state.value.copy(
                        messages = history + ChatMessage(role = ChatMessage.Role.USER, content = turn.text, at = turn.sentAt),
                    )
                deliver()
            }
            // Answered while the socket was down: show the answer and its OK.
            InFlight.ANSWERED -> {
                endTurn()
                showEnding(history)
            }
            // Heard, but the answer went down with the old socket. Saying it
            // again would start a second turn on the coach's side.
            InFlight.UNANSWERED -> failTurn()
        }
    }

    private fun endTurn() {
        replyTimeout?.cancel()
        _state.value = _state.value.copy(turn = null)
    }

    // The coach can't take this reason: let the user in anyway, rather than
    // leave them walled by an outage.
    private fun failTurn() {
        if (_state.value.turn == null) return
        endTurn()
        offerFallback(_state.value.messages.settled())
    }

    // Once nothing more is coming on this socket: a reply that never started
    // goes, one cut short stays as far as it got.
    private fun List<ChatMessage>.settled() =
        mapNotNull { if (!it.streaming) it else it.copy(streaming = false).takeIf { m -> m.content.isNotEmpty() } }

    // A local notice with its own OK, for the reason in the last user message.
    private fun offerFallback(messages: List<ChatMessage>) {
        val reason = messages.lastOrNull { it.role == ChatMessage.Role.USER }?.content ?: return
        val withNotice =
            messages +
                ChatMessage(
                    role = ChatMessage.Role.NOTICE,
                    content = "Coach can't be reached right now. Go ahead — take $FALLBACK_MINUTES minutes.",
                )
        expiryJob?.cancel()
        _state.value =
            _state.value.copy(
                messages = withNotice,
                pendingOk =
                    PendingOk(
                        messageIndex = withNotice.lastIndex,
                        minutes = FALLBACK_MINUTES,
                        reason = reason,
                        reply = "",
                        source = SOURCE_FALLBACK,
                        offer = null,
                    ),
            )
    }

    // The coach's OK counts only on its latest reply, only once, and only for
    // a few minutes — an OK left in yesterday's thread is not a way in today.
    private fun latestOk(messages: List<ChatMessage>): PendingOk? {
        val idx = messages.lastIndex
        val last = messages.getOrNull(idx) ?: return null
        if (last.role != ChatMessage.Role.ASSISTANT || last.streaming) return null
        val offer = last.ok ?: return null
        if (offer in takenOffers || !Instant.now().isBefore(offer.at.plus(OK_LIFETIME))) return null
        return PendingOk(
            messageIndex = idx,
            minutes = offer.minutes,
            reason = messages.reasonFor(idx),
            reply = last.content,
            source = SOURCE_CHAT,
            offer = offer,
        )
    }

    // How the latest reply ended, an OK or a question, until it goes stale.
    private fun showEnding(messages: List<ChatMessage>) {
        val ok = latestOk(messages)
        val question = messages.openQuestion(Instant.now())
        expiryJob?.cancel()
        _state.value = _state.value.copy(pendingOk = ok, minChars = question?.minChars ?: 1)
        val at = ok?.offer?.at ?: question?.at ?: return
        expiryJob =
            viewModelScope.launch {
                delay(Duration.between(Instant.now(), at.plus(OK_LIFETIME)).toMillis().coerceAtLeast(0))
                _state.value = _state.value.copy(pendingOk = null, minChars = 1)
            }
    }

    private fun chatService(): AgentChatService? =
        FocusMonitorService.getInstance()?.getAgentChatService()

    companion object {
        private const val FALLBACK_MINUTES = 10
        private const val SOURCE_CHAT = "chat"
        private const val SOURCE_FALLBACK = "fallback"

        // How long the OK waits for the server's release before handing the
        // app back anyway.
        private const val RELEASE_WAIT_MS = 5_000L

        private const val REPLY_TIMEOUT_MS = 30_000L
    }
}
