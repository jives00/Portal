package com.portal.app

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import kotlin.concurrent.thread

/** Sends ToDo changes made on the phone while Portal was out of reach, as soon as a network is back. */
class SyncJob : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        val app = applicationContext
        thread {
            val ok = TodoRepo.refresh(app)
            if (ok) TodoWidget.drawAll(app)
            jobFinished(params, !ok && TodoRepo.hasPending(app)) // retry later while something is still queued
        }
        return true
    }

    override fun onStopJob(params: JobParameters) = true

    companion object {
        private const val ID = 4101

        fun schedule(context: Context) {
            val job = JobInfo.Builder(ID, ComponentName(context, SyncJob::class.java))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .build()
            runCatching { context.getSystemService(JobScheduler::class.java).schedule(job) }
        }
    }
}
