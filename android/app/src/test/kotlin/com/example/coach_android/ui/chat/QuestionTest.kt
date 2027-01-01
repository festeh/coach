package com.example.coach_android.ui.chat

import com.example.coach_android.data.agentchat.ChatMessage
import com.example.coach_android.data.agentchat.Question
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

// The coach's question holds back short messages, and its answer is journaled
// together with the request it was asked about.
class QuestionTest {
    private val at = Instant.parse("2027-01-01T10:00:00Z")
    private val question = Question(minChars = 40, at = at)
    private val asked =
        listOf(
            ChatMessage(ChatMessage.Role.USER, "30 минут твиттер", at),
            ChatMessage(ChatMessage.Role.ASSISTANT, "Было там что-то стоящее?", at, question = question),
        )

    private fun reasonAfter(said: String) =
        (asked + ChatMessage(ChatMessage.Role.USER, said, at) + ChatMessage(ChatMessage.Role.ASSISTANT, "Третий раз.", at)).reasonFor(3)

    @Test
    fun aQuestionWaitsWhileItIsFreshAndTheLastThingSaid() {
        assertEquals(question, asked.openQuestion(at.plusSeconds(299)))
        assertNull(asked.openQuestion(at.plusSeconds(300)))
        assertNull((asked + ChatMessage(ChatMessage.Role.USER, "x", at)).openQuestion(at))
        assertNull(emptyList<ChatMessage>().openQuestion(at))
    }

    @Test
    fun anAnswerIsJournaledWithItsRequest() {
        val answer = "нет, просто листал, потому что не хотел работать"
        assertEquals("30 минут твиттер — $answer", reasonAfter(answer))
    }

    @Test
    fun aShortMessageAfterAStaleQuestionIsARequestOfItsOwn() {
        assertEquals("напечатать договор", reasonAfter("напечатать договор"))
    }
}
