package io.prismtest.agent

import android.view.accessibility.AccessibilityEvent
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// AccessibilityEvent.TYPE_* are compile-time constants inlined by the compiler, so this test
// never loads the android.jar stub class.
class StabilityEventTest {
    @Test
    fun countsTheFourStabilityEventTypes() {
        assertTrue(isStabilityEvent(AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED))
        assertTrue(isStabilityEvent(AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED))
        assertTrue(isStabilityEvent(AccessibilityEvent.TYPE_WINDOWS_CHANGED))
        assertTrue(isStabilityEvent(AccessibilityEvent.TYPE_VIEW_SCROLLED))
    }

    @Test
    fun ignoresTextChangedAndSelected() {
        assertFalse(isStabilityEvent(AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED))
        assertFalse(isStabilityEvent(AccessibilityEvent.TYPE_VIEW_SELECTED))
    }

    @Test
    fun ignoresOtherTypes() {
        assertFalse(isStabilityEvent(AccessibilityEvent.TYPE_VIEW_CLICKED))
        assertFalse(isStabilityEvent(AccessibilityEvent.TYPE_VIEW_FOCUSED))
        // TYPE_ANNOUNCEMENT is deprecated from API 36 but still sent by apps and by API 29..35.
        @Suppress("DEPRECATION")
        assertFalse(isStabilityEvent(AccessibilityEvent.TYPE_ANNOUNCEMENT))
        assertFalse(isStabilityEvent(0))
    }
}
