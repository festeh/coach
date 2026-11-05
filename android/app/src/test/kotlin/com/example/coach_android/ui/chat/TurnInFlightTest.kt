package com.example.coach_android.ui.chat

import com.example.coach_android.data.agentchat.ChatMessage
import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant

// After a dropped socket, the replayed thread decides whether the reason is
// sent again, its answer shown, or the user let in without one.
class TurnInFlightTest {
    private val sentAt = Instant.parse("2026-11-05T10:00:00Z")
    private val turn = Turn("work email", sentAt)

    private fun user(
        text: String,
        secondsFromSend: Long,
    ) = ChatMessage(ChatMessage.Role.USER, text, at = sentAt.plusSeconds(secondsFromSend))

    private fun reply(secondsFromSend: Long) = ChatMessage(ChatMessage.Role.ASSISTANT, "Go ahead.", at = sentAt.plusSeconds(secondsFromSend))

    @Test
    fun aReasonMissingFromTheThreadWasNeverHeard() {
        assertEquals(InFlight.UNHEARD, turn.inFlight(listOf(user("one video", -600), reply(-597))))
    }

    @Test
    fun anEarlierMessageInTheSameWordsIsNotThisOne() {
        assertEquals(InFlight.UNHEARD, turn.inFlight(listOf(user("work email", -60), reply(-57))))
    }

    @Test
    fun aReasonFollowedByAReplyWasAnswered() {
        assertEquals(InFlight.ANSWERED, turn.inFlight(listOf(user("work email", 1), reply(4))))
    }

    @Test
    fun aReasonWithNothingAfterItWentUnanswered() {
        assertEquals(InFlight.UNANSWERED, turn.inFlight(listOf(reply(-300), user("work email", 1))))
    }

    @Test
    fun aServerClockSlightlyBehindThePhoneStillCounts() {
        assertEquals(InFlight.UNANSWERED, turn.inFlight(listOf(user("work email", -3))))
    }
}
