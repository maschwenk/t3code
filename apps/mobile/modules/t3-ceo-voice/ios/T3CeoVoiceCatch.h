#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Runs `block` and returns the Objective-C exception it raised, or nil. Swift can't catch these:
/// AVAudioPlayerNode's play() raises one when the engine stopped a moment before the call.
FOUNDATION_EXPORT NSException *_Nullable T3CeoVoiceCatchException(NS_NOESCAPE void (^block)(void));

NS_ASSUME_NONNULL_END
