// The address "/" used to be cached for an hour, so a device can still hold the page of the previous release,
// which asks for this file. Send it to the current page instead of leaving a blank screen.
window.location.replace("/system-preview.html");
