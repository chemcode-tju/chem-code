#import "ChemCode.h"

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        __attribute__((objc_precise_lifetime)) ChemCode *delegate = [[ChemCode alloc] init];
        app.delegate = delegate;
        BOOL quiet = [NSProcessInfo.processInfo.environment[@"CHEM_CODE_MONITOR_WAKE"] isEqual:@"1"];
        [app setActivationPolicy:quiet ? NSApplicationActivationPolicyAccessory : NSApplicationActivationPolicyRegular];
        [app run];
        app.delegate = nil;
    }
    return 0;
}
