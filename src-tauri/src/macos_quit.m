#import <AppKit/AppKit.h>
#import <objc/runtime.h>

extern bool tagify_request_quit(void);

static NSApplicationTerminateReply shouldTerminate(id delegate, SEL action, NSApplication *app) {
    return tagify_request_quit() ? NSTerminateNow : NSTerminateCancel;
}

// AppKit's Quit, Dock and Apple events bypass the Tauri window close event.
// Keep Tao's delegate and all its existing callbacks.
bool tagify_install_quit_handler(void) {
    id delegate = NSApp.delegate;
    if (!delegate || !class_addMethod(object_getClass(delegate),
                                      @selector(applicationShouldTerminate:),
                                      (IMP)shouldTerminate, "Q@:@")) {
        return false;
    }
    // AppKit caches the optional delegate selectors on assignment.
    NSApp.delegate = nil;
    NSApp.delegate = delegate;
    return true;
}
